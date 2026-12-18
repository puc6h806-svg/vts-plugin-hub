using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.WebSockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Only the local file:// dashboard has the per-process key. Never expose it over HTTP.
public static class PluginInstaller
{
    const int MB = 1024 * 1024;
    static readonly string Key = Guid.NewGuid().ToString("N");
    static readonly SemaphoreSlim Writer = new SemaphoreSlim(1, 1);
    static string plugins, catalog;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    const string Prefix = "window.VTSHub.installed = ";
    public class Package
    {
        public string id, name, version, entry;
        public string[] scripts, styles, requiredPermissions;
    }

    public static void Init(string path)
    {
        plugins = Directory.GetParent(path).FullName;
        var core = Path.Combine(Directory.GetParent(plugins).FullName, "core");
        catalog = Path.Combine(core, "installed.js");
        File.WriteAllText(Path.Combine(core, "install-key.js"), "window.VTSHub.installKey = '" + Key + "';", Utf8);
    }

    static void Require(bool ok, string message)
    {
        if (!ok) throw new InvalidDataException(message);
    }

    static string SafePath(string path)
    {
        Require(!String.IsNullOrWhiteSpace(path) && path.Length <= 180, "文件路径为空或过长。");
        foreach (string part in path.Split('/'))
        {
            Require(Regex.IsMatch(part, @"\A[\p{L}\p{N}_-][\p{L}\p{N}_ .()@+-]*\z") &&
                !part.EndsWith(".") && !part.EndsWith(" ") &&
                !Regex.IsMatch(part, @"^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)", RegexOptions.IgnoreCase),
                "ZIP 中含不安全或不支持的路径。");
        }
        return path;
    }

    static Package Inspect(ZipArchive zip, Dictionary<string, ZipArchiveEntry> files, JavaScriptSerializer json)
    {
        Require(zip.Entries.Count > 0 && zip.Entries.Count <= 512, "请使用包含 1 至 512 个条目的插件包。");
        var manifests = zip.Entries.Where(e => e.FullName.Replace('\\', '/').Split('/').Last() == "plugin.json").ToArray();
        Require(manifests.Length == 1, "ZIP 中需有且仅有一个 plugin.json。");
        var manifest = manifests[0];
        var root = manifest.FullName.Substring(0, manifest.FullName.Length - "plugin.json".Length).Replace('\\', '/');
        Require(root.Split('/').Length <= 2, "请将 plugin.json 放在 ZIP 根目录或一层插件文件夹中。");
        long total = 0;
        foreach (var e in zip.Entries)
        {
            var full = e.FullName.Replace('\\', '/');
            bool dir = full.EndsWith("/");
            SafePath(dir ? full.Substring(0, full.Length - 1) : full);
            Require(full.StartsWith(root, StringComparison.Ordinal), "一个 ZIP 只能包含一个插件目录。");
            if (dir) continue;
            string file = full.Substring(root.Length);
            Require(!files.ContainsKey(file), "ZIP 中存在重复文件名。");
            Require(Regex.IsMatch(file, @"\.(js|css|json|html?|png|gif|webp|jpe?g|svg|ico|avif|mp3|wav|ogg|mp4|webm|woff2?|ttf|txt|md)$",
                RegexOptions.IgnoreCase), "仅允许网页插件代码、说明和常用素材文件。");
            Require(e.Length <= 64 * MB - total, "解压后总大小不能超过 64 MB。");
            total += e.Length;
            files.Add(file, e);
        }
        Require(manifest.Length <= 65536, "plugin.json 不能超过 64 KB。");
        Package p;
        try {
            using (var data = new MemoryStream()) {
                Extract(manifest, data);
                p = json.Deserialize<Package>(Utf8.GetString(data.ToArray()).TrimStart('\uFEFF'));
            }
        } catch (Exception) { throw new InvalidDataException("无法读取 plugin.json，请检查 UTF-8 编码与 JSON 格式。"); }

        Require(p != null && Regex.IsMatch(p.id ?? "", @"\A[a-z][a-z0-9_-]{0,47}\z") && p.id != "dashboard",
            "插件 ID 需以小写字母开头，最多 48 位，只能含小写字母、数字、横线和下划线。");
        SafePath(p.id);
        Require(!String.IsNullOrWhiteSpace(p.name) && p.name.Length <= 80, "请在 plugin.json 填写插件名称 name。");
        p.version = p.version ?? "1.0.0";
        p.scripts = p.scripts ?? new [] { p.entry ?? "index.js" };
        p.styles = p.styles ?? (files.ContainsKey("style.css") ? new [] { "style.css" } : new string[0]);
        p.requiredPermissions = p.requiredPermissions ?? new string[0];
        Require(p.version.Length <= 40 && !Regex.IsMatch(p.name + p.version, @"[\p{Cc}\p{Cf}]"), "插件名称或版本号不规范。");
        Require(p.requiredPermissions.Length <= 32 && p.requiredPermissions.All(v =>
            Regex.IsMatch(v ?? "", @"\A[a-zA-Z][a-zA-Z0-9_]{0,79}\z")), "requiredPermissions 中包含无效权限名。");
        Require(p.scripts.Length > 0 && p.scripts.Length + p.styles.Length <= 32, "插件必须有入口，脚本和样式总数不能超过 32。");
        foreach (string s in p.scripts) Require(files.ContainsKey(SafePath(s)) && s.EndsWith(".js"), "找不到脚本入口，请检查 index.js 或 scripts。");
        foreach (string s in p.styles) Require(files.ContainsKey(SafePath(s)) && s.EndsWith(".css"), "找不到指定样式，请检查 styles。");
        Require(!Directory.Exists(Path.Combine(plugins, p.id)), "此 ID 的插件目录已存在，未覆盖原文件。");
        return p;
    }

    static void Extract(ZipArchiveEntry entry, Stream output)
    {
        using (var input = entry.Open()) {
            var buffer = new byte[65536];
            long left = entry.Length;
            int n;
            while ((n = input.Read(buffer, 0, buffer.Length)) > 0) {
                Require(n <= left, "ZIP 文件大小异常。");
                output.Write(buffer, 0, n);
                left -= n;
            }
            Require(left == 0, "ZIP 文件不完整。");
        }
    }

    static async Task<byte[]> Read(WebSocket ws, WebSocketMessageType type, int max)
    {
        using (var timer = new CancellationTokenSource(TimeSpan.FromMinutes(3)))
        using (var data = new MemoryStream()) {
            var buf = new ArraySegment<byte>(new byte[32768]);
            while (true) {
                var part = await ws.ReceiveAsync(buf, timer.Token);
                Require(part.MessageType == type && part.Count <= max - data.Length, "传输中断或 ZIP 超过 32 MB。");
                data.Write(buf.Array, 0, part.Count);
                if (part.EndOfMessage) return data.ToArray();
            }
        }
    }

    static Task Send(WebSocket ws, string text)
    {
        return ws.SendAsync(new ArraySegment<byte>(Utf8.GetBytes(text)), WebSocketMessageType.Text, true, CancellationToken.None);
    }

    static void Save(Package p, JavaScriptSerializer json)
    {
        string current = File.ReadAllText(catalog, Utf8).Trim();
        Require(current.StartsWith(Prefix, StringComparison.Ordinal), "已安装插件清单格式错误。");
        var list = json.Deserialize<List<Package>>(current.Substring(Prefix.Length).TrimEnd(';'));
        list.RemoveAll(item => item.id == p.id);
        list.Add(p);
        var tmp = catalog + "." + Guid.NewGuid().ToString("N");
        try {
            File.WriteAllText(tmp, Prefix + json.Serialize(list) + ";", Utf8);
            File.Replace(tmp, catalog, null);
        } finally { if (File.Exists(tmp)) File.Delete(tmp); }
    }

    public static async Task Handle(WebSocket ws)
    {
        bool locked = false;
        string pending = null, reason = null;
        var json = new JavaScriptSerializer { RecursionLimit = 12 };
        try {
            Require(Utf8.GetString(await Read(ws, WebSocketMessageType.Text, 64)) == Key,
                "安装服务与当前目录不匹配，请用本目录的启动脚本重开。");
            await Send(ws, "ready");
            var bytes = await Read(ws, WebSocketMessageType.Binary, 32 * MB);
            using (var zip = new ZipArchive(new MemoryStream(bytes), ZipArchiveMode.Read)) {
                var files = new Dictionary<string, ZipArchiveEntry>(StringComparer.OrdinalIgnoreCase);
                var p = Inspect(zip, files, json);
                await Send(ws, "preview:" + json.Serialize(p));
                if (Utf8.GetString(await Read(ws, WebSocketMessageType.Text, 16)) != "install") return;
                locked = Writer.Wait(0);
                Require(locked, "正在安装另一个插件，请稍后重试。");
                var dest = Path.Combine(plugins, p.id);
                Require(!Directory.Exists(dest), "插件已存在，未覆盖。");
                Require((File.GetAttributes(plugins) & FileAttributes.ReparsePoint) == 0, "插件目录不能是链接。");
                pending = Path.Combine(plugins, ".install-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(pending);
                foreach (var file in files) {
                    var path = Path.GetFullPath(Path.Combine(pending, file.Key));
                    Require(path.StartsWith(pending + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase), "无效的文件路径。");
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    using (var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write))
                        Extract(file.Value, stream);
                }
                Directory.Move(pending, dest);
                pending = dest;
                await Send(ws, "load");
                if (Utf8.GetString(await Read(ws, WebSocketMessageType.Text, 16)) != "commit") return;
                Save(p, json);
                pending = null;
                await Send(ws, "done");
            }
        }
        catch (Exception ex) {
            reason = ex is InvalidDataException ? ex.Message : "请检查 ZIP 格式、路径长度和插件目录写入权限。";
        }
        finally {
            try {
                if (pending != null && Directory.Exists(pending)) Directory.Delete(pending, true);
            } finally { if (locked) Writer.Release(); }
        }
        if (reason != null && ws.State == WebSocketState.Open) await Send(ws, "error:" + reason);
    }
}
