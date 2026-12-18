using System;
using System.IO;
using System.Text;
using System.Net;
using System.Net.WebSockets;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;

// Local Web Item relay. Only the controller can publish; viewers receive the
// cropped image once, then small animation snapshots on each change.
public static class TreeRelay
{
    const string Origin = "http://127.0.0.1:8765";
    static readonly object Gate = new object();
    static readonly HashSet<WebSocket> Controllers = new HashSet<WebSocket>();
    static readonly HashSet<WebSocket> Viewers = new HashSet<WebSocket>();
    static readonly Dictionary<string, string> Files = new Dictionary<string, string> {
        { "/tree", "renderer.html" }, { "/tree.js", "tree.js" }, { "/renderer.js", "renderer.js" }
    };
    static WebSocket publisher;
    static string image, state, directory;
    static DateTime lastActive = DateTime.UtcNow;

    public static void Run(string path)
    {
        directory = path;
        using (var server = new HttpListener())
        {
            server.Prefixes.Add(Origin + "/");
            try { server.Start(); }
            catch (HttpListenerException error)
            {
                if (error.ErrorCode == 183) return; // A copy is already serving the port.
                throw;
            }
            try { PluginInstaller.Init(directory); }
            catch (Exception ex) { Console.Error.WriteLine(ex.Message); }
            // The launcher can be used again after all browser windows close.
            while (true)
            {
                var incoming = server.GetContextAsync();
                while (!incoming.Wait(10000))
                {
                    lock (Gate)
                    {
                        if (Controllers.Count + Viewers.Count == 0 &&
                            (DateTime.UtcNow - lastActive).TotalSeconds > 90) return;
                    }
                }
                var context = incoming.Result;
                Task.Run(() => Handle(context));
            }
        }
    }

    static async Task Handle(HttpListenerContext context)
    {
        var request = context.Request;
        var response = context.Response;
        WebSocket socket = null;
        try
        {
            string route = request.Url.AbsolutePath;
            if (!IPAddress.IsLoopback(request.RemoteEndPoint.Address) ||
                request.UserHostName != "127.0.0.1:8765" || request.HttpMethod != "GET")
            {
                response.StatusCode = 403;
                return;
            }
            if (!request.IsWebSocketRequest)
            {
                string file;
                if (!Files.TryGetValue(route, out file))
                {
                    response.StatusCode = 404;
                    return;
                }
                byte[] body = File.ReadAllBytes(Path.Combine(directory, file));
                response.ContentType = (file.EndsWith(".js") ? "text/javascript" : "text/html") + "; charset=utf-8";
                response.Headers["Cache-Control"] = "no-store";
                response.Headers["X-Frame-Options"] = "DENY";
                response.Headers["X-Content-Type-Options"] = "nosniff";
                response.ContentLength64 = body.Length;
                await response.OutputStream.WriteAsync(body, 0, body.Length);
                return;
            }

            if (route == "/install" && request.Headers["Origin"] == "null")
            {
                using (var installer = (await context.AcceptWebSocketAsync(null)).WebSocket)
                {
                    await PluginInstaller.Handle(installer);
                    if (installer.State == WebSocketState.Open || installer.State == WebSocketState.CloseReceived)
                        using (var timer = new CancellationTokenSource(5000))
                            await installer.CloseAsync(WebSocketCloseStatus.NormalClosure, "", timer.Token);
                }
                return;
            }
            bool control = route == "/control";
            if ((control && request.Headers["Origin"] != "null") ||
                (!control && (route != "/view" || request.Headers["Origin"] != Origin)))
            {
                response.StatusCode = 403;
                return;
            }
            socket = (await context.AcceptWebSocketAsync(null)).WebSocket;
            lock (Gate)
            {
                if (control) Controllers.Add(socket);
                else
                {
                    Viewers.Add(socket);
                    if (image != null) Send(socket, image);
                    if (state != null) Send(socket, state);
                }
                Status();
            }

            var buffer = new byte[16384];
            using (var message = new MemoryStream())
            {
                while (socket.State == WebSocketState.Open)
                {
                    var part = await socket.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None);
                    if (!control || part.MessageType != WebSocketMessageType.Text ||
                        message.Length + part.Count > 2000000) break;
                    message.Write(buffer, 0, part.Count);
                    if (!part.EndOfMessage) continue;
                    string text = Encoding.UTF8.GetString(message.GetBuffer(), 0, (int)message.Length);
                    message.SetLength(0);
                    lock (Gate) Publish(socket, text);
                }
            }
        }
        catch (Exception error) { Console.Error.WriteLine(error.Message); }
        finally
        {
            if (socket == null) { if (response.StatusCode != 101) response.Close(); }
            else
            {
                lock (Gate)
                {
                    Controllers.Remove(socket);
                    Viewers.Remove(socket);
                    if (publisher == socket) Clear();
                    lastActive = DateTime.UtcNow;
                    Status();
                }
                socket.Dispose();
            }
        }
    }

    // Serialize small broadcasts so a late join cannot overtake an avatar update.
    static void Send(WebSocket socket, string text)
    {
        if (socket.State != WebSocketState.Open) return;
        try
        {
            using (var timeout = new CancellationTokenSource(2000))
            {
                var bytes = new ArraySegment<byte>(Encoding.UTF8.GetBytes(text));
                socket.SendAsync(bytes, WebSocketMessageType.Text, true, timeout.Token).GetAwaiter().GetResult();
            }
        }
        catch (Exception) { socket.Abort(); }
    }

    static void Status()
    {
        foreach (var client in Controllers)
        {
            string role = publisher == null ? "ready" : publisher == client ? "live" : "busy";
            Send(client, "status:" + role + ":" + Viewers.Count);
        }
    }

    static void Clear()
    {
        publisher = null;
        image = state = null;
        foreach (var viewer in Viewers) Send(viewer, "clear");
    }

    static void Publish(WebSocket client, string text)
    {
        if (text == "ping") { Send(client, "pong"); return; }
        if (publisher != null && client != publisher) { Status(); return; }
        if (text == "stop")
        {
            if (publisher == client) Clear();
            Status();
            return;
        }
        if (text.StartsWith("head:data:image/png;base64,", StringComparison.Ordinal))
        {
            publisher = client;
            image = text;
            state = null;
            Status();
        }
        else if (publisher == client && text.StartsWith("state:", StringComparison.Ordinal) && text.Length < 2048)
        {
            state = text;
        }
        else return;
        foreach (var viewer in Viewers) Send(viewer, text);
    }
}
