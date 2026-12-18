@echo off
chcp 65001 >nul
echo 正在启动 VTS 插件控制中心...
pushd "%~dp0"
start "" powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "Add-Type -Path '.\plugins\head-tree\TreeRelay.cs','.\core\PluginInstaller.cs' -ReferencedAssemblies 'System.dll','System.Core.dll','System.IO.Compression.dll','System.Web.Extensions.dll' -ErrorAction Stop; [TreeRelay]::Run((Resolve-Path '.\plugins\head-tree').Path)"
start "" "%~dp0index.html"
popd
