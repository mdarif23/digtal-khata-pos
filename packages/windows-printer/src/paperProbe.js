// Only called by the opt-in, exact-queue preflight. This fixed ESC/POS
// request (DLE EOT 4) asks for roll status. No reset, feed or drawer bytes.
// Open exclusively, close before spooling, and bound the entire probe in
// printerStates' short-lived process. Never retry or fall back to another port.
export const paperProbe = String.raw`
function Get-RollStatus($printer) {
  if ($printer.Name -cne $env:EZPOS_HEALTH_QUEUE -or
      $printer.PortName -cne $env:EZPOS_PAPER_PORT -or
      $printer.PortName -notmatch '^USB\d+$' -or
      $printer.JobCount -ne 0 -or $printer.PrinterStatus.ToString() -ne 'Normal') {return $null}
  $key=Get-Item -LiteralPath ('HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors\USB Monitor\Ports\'+$printer.PortName)
  $id=$key.GetValue('Device Id')
  $path=$key.GetValue('Device Path')
  if ($id -isnot [string] -or $id -notmatch '^USB\\VID_[0-9A-F]{4}&PID_[0-9A-F]{4}(&MI_[0-9A-F]{2})?\\[^\\]+$' -or
      $id.Split('\')[1] -ine $env:EZPOS_PAPER_MODEL) {return $null}
  $expected='\\?\'+($id -replace '\\','#')+'#{28d78fad-5a12-11d1-ae5b-0000f803a8c2}'
  if ($path -isnot [string] -or $path -ine $expected) {return $null}
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class PaperSensor {
  [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)]
  private static extern SafeFileHandle CreateFileW(string name,uint access,uint share,IntPtr sec,uint open,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)]
  private static extern bool WriteFile(SafeFileHandle h,byte[] data,int n,out uint written,IntPtr o);
  [DllImport("kernel32.dll",SetLastError=true)]
  private static extern bool ReadFile(SafeFileHandle h,[Out]byte[] data,int n,out uint read,IntPtr o);
  public static int Query(string name){
    using (var handle=CreateFileW(name,0xC0000000,0,IntPtr.Zero,3,0,IntPtr.Zero)){
      if (handle.IsInvalid) throw new Exception("Open error "+Marshal.GetLastWin32Error());
      uint n;
      if (!WriteFile(handle,new byte[]{0x10,0x04,0x04},3,out n,IntPtr.Zero)||n!=3) throw new Exception("Sensor request error "+Marshal.GetLastWin32Error());
      var result=new byte[64];
      if (!ReadFile(handle,result,64,out n,IntPtr.Zero)) throw new Exception("Sensor read error "+Marshal.GetLastWin32Error());
      if(n!=1)throw new Exception("Unexpected reply length "+n);
      return result[0];
    }
  }
}
'@
  return [PaperSensor]::Query($path)
}
`;
