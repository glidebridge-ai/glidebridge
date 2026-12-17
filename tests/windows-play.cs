// Compile-only check of native/Play.cs (Live mode playback, #19). Nothing runs and no audio device is opened.
//   Windows: C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /langversion:5 /target:library /out:%TEMP%\play.dll native\Play.cs
//   Mono:    mcs -langversion:5 -target:library -out:/tmp/play.dll native/Play.cs
// Optional real check (Windows PC with speakers; plays a tone): compile with a Main that calls GlidePlay.Run() and feed GBPLAY01 frames
// ('A' audio, 'M' mark, 'C' clear, 'Q' quit) on stdin. The Live manual checklist is added to docs/TESTING.md in W10d.
