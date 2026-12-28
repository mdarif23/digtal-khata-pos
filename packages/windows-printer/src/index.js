import { labelProbe } from "./labelProbe.js";
import { paperProbe } from "./paperProbe.js";

export function classifyPrinter(status) {
  const values=status.toLowerCase().split(",").map(s=>s.replace(/\s+/g,""));
  if(values.includes("paperout"))return "paper_out";
  if(values.includes("paperjam"))return "jammed";
  if(values.some(s=>["offline","notavailable","paused"].includes(s)))return "offline";
  if(values.some(s=>["error","dooropen","userintervention","paperproblem","outofmemory","notoner"].includes(s)))return "attention";
  // Unrecognized driver values cannot establish that a queue is ready.
  const usable = ["normal","printing","processing","busy","waiting","ioactive","warmingup","powersave","tonerlow"];
  return values.every(value => usable.includes(value)) ? "listed" : "unknown";
}

// ESC/POS DLE EOT 4. Reject malformed and ambiguous replies. Bits 2/3
// indicate near-end only. Both bits 5/6 must be set to mean paper out.
export function rollState(value) {
  switch (value) {
    case 0x12: case 0x1e: return "listed";
    case 0x72: case 0x7e: return "paper_out";
    default: return "unknown";
  }
}

function labelState(value) {
  if (value === "offline") return "offline";
  if (value === "busy") return "attention";
  if (!Number.isInteger(value) || value < 0 || value > 255) return "unknown";
  if (value & 2) return "jammed";
  if (value & 4) return "paper_out";
  return value === 0 ? "listed" : "attention";
}

export function classifyQueue(row, sensor, labelDispatch = false) {
  const state = classifyPrinter(row.State);
  const rp4xx = labelDispatch && [row.Name, row.Driver].some(name =>
    typeof name === "string" && /\bRP4xx\b.*\bTSPL\b/i.test(name));
  if (!/^USB\d+$/i.test(row.Port)) return sensor || rp4xx ? "unknown" : state;
  if (row.Usb === "absent") return "offline";
  if (state === "listed" && row.Usb !== "present") return "unknown";
  if (rp4xx && state === "listed") {
    return row.State === "Normal" ? labelState(row.Label) : "unknown";
  }
  if (sensor && state === "listed") {
    if (sensor.queue !== row.Name || sensor.port !== row.Port || row.State !== "Normal") return "unknown";
    return rollState(row.Roll);
  }
  return state;
}

// A powered-off USB printer can still report Normal. The USB monitor's
// "Parent Device Id" is often the hub, which stays present with no printer.
// Resolve the exact port's "Device Id". Only an explicitly bound dispatch
// may request roll or label status. Background polling never sends bytes.
export function queueCheck(queue, sensor, labelDispatch = false) {
  if (labelDispatch && (!queue || sensor !== undefined)) return null;
  if (queue !== undefined && (typeof queue !== "string" || !queue.trim() || /[\x00-\x1f\x7f]/.test(queue))) return null;
  if (sensor !== undefined && (!sensor || !queue || queue !== sensor.queue ||
      typeof sensor.port !== "string" || !/^USB\d+$/.test(sensor.port) ||
      typeof sensor.usbModel !== "string" || !/^VID_[0-9a-f]{4}&PID_[0-9a-f]{4}(&MI_[0-9a-f]{2})?$/i.test(sensor.usbModel))) return null;
  const script=String.raw`$ErrorActionPreference='Stop'
    $ProgressPreference='SilentlyContinue'
    [Console]::OutputEncoding=[Text.Encoding]::UTF8
    ${sensor ? paperProbe : labelDispatch ? labelProbe : ""}
    function Get-UsbPresence([string]$port) {
      try {
        $path='HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors\USB Monitor\Ports\'+$port
        $id=(Get-Item -LiteralPath $path).GetValue('Device Id')
        if ($id -isnot [string] -or $id -notmatch '^USB(PRINT)?\\[^\\]+\\[^\\]+$') {return 'unknown'}
        $devices=@(Get-PnpDevice -InstanceId $id -ErrorAction Stop)
        if ($devices.Count -ne 1) {return 'unknown'}
        $device=$devices[0]
        if ($device.InstanceId -ne $id -or $device.Present -isnot [bool]) {return 'unknown'}
        if (!$device.Present) {return 'absent'}
        if ($device.Status -eq 'OK') {return 'present'}
      } catch {}
      return 'unknown'
    }
    $target=$env:EZPOS_HEALTH_QUEUE
    $installed=@(if ($target) {Get-Printer -Name ([WildcardPattern]::Escape($target))} else {Get-Printer})
    $queues=@($installed | ForEach-Object {
      $port=$_.PortName
      $row=@{Name=$_.Name;State=$_.PrinterStatus.ToString();Port=$port}
      if ($port -match '^USB\d+$') {$row.Usb=Get-UsbPresence $port}
      ${labelDispatch ? String.raw`$row.Driver=$_.DriverName
      if ($installed.Count -eq 1 -and $row.Usb -eq 'present' -and
          ($row.Name -match '\bRP4xx\b.*\bTSPL\b' -or $row.Driver -match '\bRP4xx\b.*\bTSPL\b')) {
        $row.Label=Get-LabelStatus $_
      }` : ""}
      if ($env:EZPOS_PAPER_PORT -and $installed.Count -eq 1 -and $row.Usb -eq 'present') {
        $row.Roll=Get-RollStatus $_
      }
      $row
    })
    ConvertTo-Json -InputObject $queues -Compress`;
  return {
    script,
    // Allow for cold Windows printer discovery within the 20-second job deadline.
    timeoutMs: labelDispatch ? 8500 : 5000,
    env: {
      EZPOS_HEALTH_QUEUE: queue ?? "",
      EZPOS_PAPER_PORT: sensor?.port ?? "",
      EZPOS_PAPER_MODEL: sensor?.usbModel ?? "",
    },
    read(stdout) {
      const states = new Map();
      try {
        const rows = JSON.parse(stdout);
        if (!Array.isArray(rows) || (queue && (rows.length !== 1 || rows[0].Name !== queue))) return states;
        for (const row of rows) {
          if (typeof row.Name !== "string" || typeof row.State !== "string" || typeof row.Port !== "string" ||
              states.has(row.Name)) return new Map();
          states.set(row.Name, classifyQueue(row, sensor, labelDispatch));
        }
      } catch { states.clear(); }
      return states;
    },
  };
}
