const $=id=>document.getElementById(id);
const form=document.querySelector("form");
const pilot=window.pilot;
const busy=value=>document.querySelectorAll("button, #hardware select, #hardware input").forEach(b=>b.disabled=value);
async function enter(input) {
  busy(true);
  $("message").textContent="Verifying this register…";
  try { if(input) await pilot.login(input); else await pilot.resume(); }
  catch {
    form.elements.password.value="";
    form.elements.code.value="";
    $("message").textContent="Unable to verify access. Check the assigned server, connection, sign-in and PC code. Existing receipts stay on this PC.";
    busy(false);
  }
}
form.onsubmit=event=>{
  event.preventDefault();
  const data=Object.fromEntries(new FormData(form));
  for(const id of ["businessId","locationId","terminalId"]) data[id]=Number(data[id]);
  if(!data.code) delete data.code;
  data.reconciled=form.elements.reconciled.checked;
  void enter(data);
};
$("resume").onclick=()=>enter();
$("support").onclick=()=>pilot.support();
const printerStatus=(text,error=false)=>{
  $("printerStatus").textContent=text;
  $("printerStatus").toggleAttribute("data-error",error);
};
function addPrinters(select,names,saved) {
  for(const name of names) select.add(new Option(name,name));
  // A stale assignment must remain visible until someone deliberately
  // replaces or removes it. Never select the first available device.
  if(saved && !names.includes(saved)) {
    const missing=new Option("Unavailable · "+saved,saved);
    missing.disabled=true;
    select.add(missing);
  }
  select.value=saved??"";
}
function printerIssue() {
  const receipt=$("printers"), label=$("labelPrinter");
  if(receipt.selectedOptions[0]?.disabled || label.selectedOptions[0]?.disabled)
    return "A saved printer is unavailable. Reconnect it and reopen setup, or change the selection before saving.";
  if(label.value && receipt.value.trim().toLowerCase()===label.value.trim().toLowerCase())
    return "Choose separate receipt and label printers.";
  if($("paperSensor").checked) {
    if(!receipt.value) return "Select a receipt printer before enabling the sensor.";
    if(!/^USB\d+$/.test($("paperPort").value))
      return "Enter the verified Windows port, starting with USB followed by digits.";
    if(!/^VID_[0-9a-f]{4}&PID_[0-9a-f]{4}(&MI_[0-9a-f]{2})?$/i.test($("paperModel").value))
      return "Enter the verified USB model ID including VID, PID and the optional MI suffix.";
  }
  return "";
}
function showSensor(sensor) {
  $("paperSensor").checked=!!sensor;
  $("sensorFields").hidden=!sensor;
  $("paperPort").value=sensor?.port??"";
  $("paperModel").value=sensor?.usbModel??"";
  if(sensor) $("sensorSettings").open=true;
}
$("hardware").onchange=event=>{
  const cleared=event.target===$("printers") && $("paperSensor").checked;
  if(event.target===$("printers")) {
    showSensor();
    $("autoDrawer").checked=false;
  }
  if(event.target===$("paperSensor")) $("sensorFields").hidden=!$("paperSensor").checked;
  const issue=printerIssue();
  printerStatus(issue || (cleared ? "Receipt printer changed. Saving will clear the previous sensor assignment." : ""),!!issue);
};
$("sensorFields").onkeydown=event=>{
  if(event.key==="Enter") event.preventDefault();
};
$("save").onclick=async()=>{
  const issue=printerIssue();
  if(issue) return printerStatus(issue,true);
  if(!$("printers").value) return printerStatus("Select a receipt printer before saving.",true);
  const queue=$("printers").value;
  const sensor=$("paperSensor").checked ? {queue,port:$("paperPort").value,usbModel:$("paperModel").value} : null;
  busy(true);
  try {
    await pilot.printer(queue,Number($("width").value),$("labelPrinter").value,sensor,$("autoDrawer").checked);
    if(!sensor) showSensor();
    printerStatus("Printer settings saved.");
  } catch {
    printerStatus("Could not save printer settings. Check the printer assignments and reopen setup.",true);
  } finally { busy(false); }
};
pilot.info().then(info=>{
  if(info.customerOrigin) {
    $("edition").textContent="WINDOWS";
    $("intro").textContent="Use your ezPos account on this PC. After signing in, open a shift under Register to start selling.";
    $("assignment").textContent=info.target
      ? "This PC is paired. Resume your session or enter your email and password."
      : "In web POS, open Settings → Hardware → Device access. Choose a dedicated terminal and issue a PC code. Enter the three IDs and the code shown there.";
    form.elements.origin.value=info.customerOrigin;
    form.elements.origin.readOnly=true;
    if(info.customerOrigin.endsWith(".invalid")) {
      $("edition").textContent="WINDOWS PREVIEW";
      $("assignment").textContent="This offline preview cannot sign in. Wait for the signed installer from ezPos.";
      $("state").textContent="Preview only · v"+info.version;
      form.querySelectorAll("input,button,select").forEach(control=>control.disabled=true);
      return;
    }
    form.elements.code.required=!info.target;
    if(info.target) form.elements.code.closest("label").hidden=true;
  }
  $("state").textContent="Local storage ready · v"+info.version;
  $("queue").textContent=info.pending+" pending · "+info.confirmed+" saved receipts"
    +(info.reserved ? " · "+info.reserved+" reserved" : "")
    +(info.pending ? ". Reconnect and check saved payments before taking cash again." : "");
  for (const [field,value] of Object.entries(info.target??{})) {
    form.elements[field].value=value;
    form.elements[field].readOnly=true;
  }
  $("resume").hidden=!info.canResume;
  addPrinters($("printers"),info.printers,info.printer);
  addPrinters($("labelPrinter"),info.printers,info.labelPrinter);
  $("width").value=String(info.width);
  $("autoDrawer").checked=info.autoDrawer===true;
  const stale=info.receiptPaperSensor && info.receiptPaperSensor.queue!==info.printer;
  showSensor(stale ? undefined : info.receiptPaperSensor);
  const issue=printerIssue() || (stale ? "The saved sensor belongs to another printer. Saving will clear it." : "");
  if(issue) {
    $("hardware").open=true;
    printerStatus(issue,true);
  }
  busy(false);
}).catch(()=>{$("state").textContent="Protected storage is unavailable. Close and reopen ezPos. Keep this profile and contact support if the problem continues.";});
