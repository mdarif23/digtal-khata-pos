// Only for a single RP4xx TSPL label dispatch. No background queries.
// Windows may report a live USB interface and Normal while unplugged.
// Run inside the queue check's time-limited child process, with no retry.
export const labelProbe = String.raw`
function Get-LabelStatus($printer) {
  if ($printer.Name -cne $env:EZPOS_HEALTH_QUEUE -or
      $printer.PortName -notmatch '^USB\d+$' -or
      $printer.PrinterStatus.ToString() -ne 'Normal') {return $null}
  $jobs=@(Get-PrintJob -PrinterName $printer.Name -ErrorAction Stop)
  if ($jobs.Count -ne 0) {return 'busy'}
  $port=Get-Item -LiteralPath ('HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors\USB Monitor\Ports\'+$printer.PortName)
  $id=$port.GetValue('Device Id')
  $path=$port.GetValue('Device Path')
  if ($id -isnot [string] -or $id -notmatch '^USB\\VID_0FE6&PID_8800\\[^\\]+$' -or
      $path -isnot [string] -or $path -ine ('\\?\'+($id -replace '\\','#')+'#{28d78fad-5a12-11d1-ae5b-0000f803a8c2}')) {return $null}
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class LabelStatus {
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true,ExactSpelling=true)]
  static extern SafeFileHandle CreateFileW(string p,uint access,uint share,IntPtr a,uint mode,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool WriteFile(SafeFileHandle h,byte[] b,int len,out uint n,IntPtr o);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool ReadFile(SafeFileHandle h,[Out]byte[] b,int len,out uint n,IntPtr o);
  static string Fault(int code) {
    return code==2 || code==3 || code==1167 ? "offline" : "unknown";
  }
  public static object Query(string path) {
    using(var h=CreateFileW(path,0xc0000000,0,IntPtr.Zero,3,0,IntPtr.Zero)){
      if(h.IsInvalid)return Fault(Marshal.GetLastWin32Error());
      uint n;
      // TSPL ESC ! ? returns one status byte. Only a zero means ready.
      if(!WriteFile(h,new byte[]{0x1b,0x21,0x3f},3,out n,IntPtr.Zero))return Fault(Marshal.GetLastWin32Error());
      if(n!=3)return "unknown";
      byte[] data=new byte[64];
      if(!ReadFile(h,data,64,out n,IntPtr.Zero))return Fault(Marshal.GetLastWin32Error());
      if(n!=1)return "unknown";
      return (int)data[0];
    }
  }
}
'@
  return [LabelStatus]::Query($path)
}
`;
