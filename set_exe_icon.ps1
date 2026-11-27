param(
  [Parameter(Mandatory=$true)][string]$ExePath,
  [Parameter(Mandatory=$true)][string]$IcoPath
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class PeIconUpdater {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr BeginUpdateResourceW(string pFileName, bool bDeleteExistingResources);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool UpdateResourceW(IntPtr hUpdate, IntPtr lpType, IntPtr lpName, ushort wLanguage, byte[] lpData, uint cbData);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool EndUpdateResourceW(IntPtr hUpdate, bool fDiscard);

  [DllImport("shell32.dll")]
  private static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

  public static int Apply(string exePath, string icoPath) {
    byte[] ico = File.ReadAllBytes(icoPath);
    if (ico.Length < 22) throw new Exception("Invalid ICO file");
    ushort type = BitConverter.ToUInt16(ico, 2);
    ushort count = BitConverter.ToUInt16(ico, 4);
    if (type != 1 || count == 0) throw new Exception("Unsupported ICO header");

    IntPtr h = BeginUpdateResourceW(exePath, false);
    if (h == IntPtr.Zero) throw new Exception("BeginUpdateResourceW failed: " + Marshal.GetLastWin32Error());

    const ushort LANG_EN_US = 1033;
    try {
      using (MemoryStream grp = new MemoryStream())
      using (BinaryWriter bw = new BinaryWriter(grp)) {
        bw.Write((ushort)0);
        bw.Write((ushort)1);
        bw.Write(count);

        for (int i = 0; i < count; i++) {
          int off = 6 + i * 16;
          byte w = ico[off];
          byte ht = ico[off + 1];
          byte cc = ico[off + 2];
          byte res = ico[off + 3];
          ushort planes = BitConverter.ToUInt16(ico, off + 4);
          ushort bitCount = BitConverter.ToUInt16(ico, off + 6);
          uint bytesInRes = BitConverter.ToUInt32(ico, off + 8);
          uint imgOff = BitConverter.ToUInt32(ico, off + 12);

          byte[] frame = new byte[bytesInRes];
          Buffer.BlockCopy(ico, (int)imgOff, frame, 0, (int)bytesInRes);
          ushort iconId = (ushort)(i + 1);
          if (!UpdateResourceW(h, new IntPtr(3), new IntPtr(iconId), LANG_EN_US, frame, bytesInRes)) {
            throw new Exception("UpdateResourceW RT_ICON #" + iconId + " failed: " + Marshal.GetLastWin32Error());
          }

          bw.Write(w); bw.Write(ht); bw.Write(cc); bw.Write(res);
          bw.Write(planes); bw.Write(bitCount); bw.Write(bytesInRes); bw.Write(iconId);
        }

        byte[] grpBytes = grp.ToArray();
        if (!UpdateResourceW(h, new IntPtr(14), new IntPtr(1), LANG_EN_US, grpBytes, (uint)grpBytes.Length)) {
          throw new Exception("UpdateResourceW RT_GROUP_ICON failed: " + Marshal.GetLastWin32Error());
        }
      }

      if (!EndUpdateResourceW(h, false)) {
        throw new Exception("EndUpdateResourceW failed: " + Marshal.GetLastWin32Error());
      }
      SHChangeNotify(0x08000000, 0, IntPtr.Zero, IntPtr.Zero);
      return count;
    } catch {
      EndUpdateResourceW(h, true);
      throw;
    }
  }
}
"@

$n = [PeIconUpdater]::Apply((Resolve-Path $ExePath).Path, (Resolve-Path $IcoPath).Path)
Write-Host ("PE_ICON_UPDATED: frames=" + $n + " -> " + $ExePath)
