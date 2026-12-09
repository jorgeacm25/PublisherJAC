param([string]$Src, [string]$Out)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class LogoTool {
  static byte[] Read(Bitmap b, out BitmapData d) {
    d = b.LockBits(new Rectangle(0, 0, b.Width, b.Height), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
    var buf = new byte[d.Stride * b.Height];
    Marshal.Copy(d.Scan0, buf, 0, buf.Length);
    return buf;
  }
  static void Write(Bitmap b, BitmapData d, byte[] buf) { Marshal.Copy(buf, 0, d.Scan0, buf.Length); b.UnlockBits(d); }

  // Caja que encierra los píxeles que se distinguen del fondo, entre las filas y0..y1
  public static Rectangle Bounds(Bitmap b, int y0, int y1, Color bg, int thr) {
    BitmapData d; var buf = Read(b, out d);
    int minX = b.Width, minY = b.Height, maxX = -1, maxY = -1;
    for (int y = y0; y < y1; y++) for (int x = 0; x < b.Width; x++) {
      int i = y * d.Stride + x * 4;
      int diff = Math.Max(Math.Abs(buf[i] - bg.B), Math.Max(Math.Abs(buf[i + 1] - bg.G), Math.Abs(buf[i + 2] - bg.R)));
      if (diff > thr) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    }
    b.UnlockBits(d);
    return Rectangle.FromLTRB(minX, minY, maxX + 1, maxY + 1);
  }

  // "Color a transparencia" contra el color de fondo: el fondo desaparece y los bordes quedan suaves
  public static Bitmap ColorToAlpha(Bitmap src, Rectangle r, Color bg) {
    var b = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppArgb);
    using (var g = Graphics.FromImage(b)) g.DrawImage(src, new Rectangle(0, 0, r.Width, r.Height), r, GraphicsUnit.Pixel);
    BitmapData d; var buf = Read(b, out d);
    double[] bgc = { bg.B, bg.G, bg.R };
    for (int i = 0; i < buf.Length; i += 4) {
      double a = 0;
      for (int c = 0; c < 3; c++) {
        double v = buf[i + c], k = bgc[c];
        double ac = v < k ? (k - v) / k : 0; // solo cuenta lo que es más oscuro que el fondo
        if (ac > a) a = ac;
      }
      a = Math.Max(0, Math.Min(1, (a - 0.09) / 0.45)); // descarta el ruido JPEG del fondo y refuerza los trazos
      if (a <= 0) { buf[i] = buf[i + 1] = buf[i + 2] = buf[i + 3] = 0; continue; }
      for (int c = 0; c < 3; c++) {
        double v = (buf[i + c] - bgc[c] * (1 - a)) / a;
        buf[i + c] = (byte)Math.Max(0, Math.Min(255, Math.Round(v)));
      }
      buf[i + 3] = (byte)Math.Round(a * 255);
    }
    Write(b, d, buf);
    return b;
  }

  // Encaja la imagen en un lienzo cuadrado (o del ancho dado) con margen y fondo opcional
  public static void Save(Bitmap img, int w, int h, double pad, Color? bg, bool rounded, string path) {
    using (var canvas = new Bitmap(w, h, PixelFormat.Format32bppArgb))
    using (var g = Graphics.FromImage(canvas)) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.InterpolationMode = InterpolationMode.HighQualityBicubic;
      g.PixelOffsetMode = PixelOffsetMode.HighQuality;
      g.CompositingQuality = CompositingQuality.HighQuality;
      g.Clear(Color.Transparent);
      if (bg.HasValue) {
        using (var br = new SolidBrush(bg.Value)) {
          if (rounded) {
            float rad = w * 0.22f;
            using (var p = new GraphicsPath()) {
              p.AddArc(0, 0, rad, rad, 180, 90); p.AddArc(w - rad, 0, rad, rad, 270, 90);
              p.AddArc(w - rad, h - rad, rad, rad, 0, 90); p.AddArc(0, h - rad, rad, rad, 90, 90);
              p.CloseFigure(); g.FillPath(br, p);
            }
          } else g.FillRectangle(br, 0, 0, w, h);
        }
      }
      double availW = w * (1 - 2 * pad), availH = h * (1 - 2 * pad);
      double s = Math.Min(availW / img.Width, availH / img.Height);
      int dw = (int)Math.Round(img.Width * s), dh = (int)Math.Round(img.Height * s);
      using (var ia = new ImageAttributes()) {
        ia.SetWrapMode(WrapMode.TileFlipXY);
        g.DrawImage(img, new Rectangle((w - dw) / 2, (h - dh) / 2, dw, dh), 0, 0, img.Width, img.Height, GraphicsUnit.Pixel, ia);
      }
      canvas.Save(path, ImageFormat.Png);
    }
  }
}
"@

$bmp = [System.Drawing.Bitmap]::FromFile($Src)
$bg = $bmp.GetPixel(12, 12)
"Fondo: $($bg.R),$($bg.G),$($bg.B)  Tamaño: $($bmp.Width)x$($bmp.Height)"

# El símbolo está arriba y el texto debajo; se separan por la franja vacía entre ambos
$all = [LogoTool]::Bounds($bmp, 0, $bmp.Height, $bg, 28)
$mark = [LogoTool]::Bounds($bmp, 0, [int]($bmp.Height * 0.60), $bg, 28)
$text = [LogoTool]::Bounds($bmp, [int]($bmp.Height * 0.60), $bmp.Height, $bg, 28)
"Todo: $all"; "Símbolo: $mark"; "Texto: $text"

$markImg = [LogoTool]::ColorToAlpha($bmp, $mark, $bg)
$fullImg = [LogoTool]::ColorToAlpha($bmp, $all, $bg)
$white = [System.Drawing.Color]::White

New-Item -ItemType Directory -Force "$Out\web", "$Out\ext", "$Out\docs" | Out-Null
# Panel: símbolo para la barra, favicon y pantalla de inicio (Android/iPhone)
[LogoTool]::Save($markImg, 256, 256, 0.02, $null, $false, "$Out\web\logo-mark.png")
[LogoTool]::Save($markImg, 64, 64, 0.02, $null, $false, "$Out\web\favicon.png")
[LogoTool]::Save($markImg, 180, 180, 0.14, $white, $false, "$Out\web\apple-touch-icon.png")
[LogoTool]::Save($markImg, 192, 192, 0.14, $white, $false, "$Out\web\icon-192.png")
[LogoTool]::Save($markImg, 512, 512, 0.14, $white, $false, "$Out\web\icon-512.png")
[LogoTool]::Save($markImg, 512, 512, 0.22, $white, $false, "$Out\web\icon-maskable-512.png")
# Extensión de Chrome
foreach ($n in 16, 32, 48, 128) { [LogoTool]::Save($markImg, $n, $n, 0.0, $null, $false, "$Out\ext\icon$n.png") }
# Logo completo (símbolo + texto) para el README y la página de opciones
$fw = 640; $fh = [int][Math]::Round(($fw * 0.84) * $fullImg.Height / $fullImg.Width / 0.80)
[LogoTool]::Save($fullImg, $fw, $fh, 0.08, $white, $true, "$Out\docs\logo.png")
# Logo completo transparente, para fondos claros (página de opciones de la extensión)
[LogoTool]::Save($fullImg, 360, [int][Math]::Round(360 * $fullImg.Height / $fullImg.Width), 0.0, $null, $false, "$Out\ext\logo.png")
$bmp.Dispose()
Get-ChildItem -Recurse $Out -Filter *.png | ForEach-Object { "{0,-28} {1,7:N0} bytes" -f $_.FullName.Substring($Out.Length + 1), $_.Length }
