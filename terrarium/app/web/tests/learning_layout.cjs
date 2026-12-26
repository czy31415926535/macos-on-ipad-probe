// WebKit-like viewport shrink / keyboard and pane scenarios in Chromium.
// No assertion here represents an iPad or a UIKit keyboard run.
const run=require("./harness.cjs"), assert=require("node:assert/strict");
const rows=new Map();
const storage=({action,id,body,revision})=>{
  if(action==="library.list")return JSON.stringify([...rows.values()]);
  rows.set(id,[id,+revision+1,body]);return String(+revision+1);
};
run(async({p,api,sample,messages})=>{
  const loc=s=>p.locator(s);
  const tap=async s=>loc(s).first().tap();
  const settle=async()=>p.evaluate(()=>new Promise(resolve=>{
    let frames=9;
    const tick=()=>{if(--frames>0)requestAnimationFrame(tick);else resolve()};
    requestAnimationFrame(tick);
  }));
  const screen=async(width,height,visible=null,offset=0)=>{
    await p.setViewportSize({width,height});
    await p.evaluate(([h,o])=>{
      const vp=window.visualViewport;
      for(const [key,value] of [["height",h],["offsetTop",o]]) {
        if(h==null)delete vp[key];else Object.defineProperty(vp,key,{value,configurable:true});
      }
      vp.dispatchEvent(new Event("resize"));vp.dispatchEvent(new Event("scroll"));
    },[visible,offset]);
    await settle();
  };
  const assertBox=async(s,limit)=>{
    const r=await loc(s).first().boundingBox();
    assert.ok(r && r.width>0 && r.x>=-1 && r.y>=-1 && r.y+r.height<=limit+1 &&
       r.x+r.width<=p.viewportSize().width+1, s+" "+JSON.stringify(r));
  };
  await p.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
  await screen(375,610);
  await assertBox(".wb-library",610);
  await loc("#editor .cm-content").focus();
  await p.keyboard.press("Control+Shift+k");
  await loc(".lab-list").waitFor();
  assert.equal(await api("text"),sample);
  await assertBox(".lab-capture",610);
  await tap(".lab-entry[data-id=bubble]");
  await assertBox(".lab-editor",610);
  await assertBox(".lab-run",610);
  const code = loc(".lab-editor .cm-content");
  const before = await code.innerText();
  await code.focus();await p.keyboard.press("Control+Enter");
  await loc(".lab-player").waitFor({timeout:18000});
  await tap(".lab-compact");assert.equal(await code.innerText(),before);
  await tap(".lab-tab-trace");
  await tap("[aria-label=下一步]");
  await assertBox(".lab-current-code",610);
  assert.match(await loc(".lab-current-code").innerText(),/L5.*a\[j/);
  await tap(".lab-current-code");
  await loc(".lab-editor .cm-line.lab-line").waitFor();
  await loc(".lab-editor .cm-content").focus();
  await p.keyboard.press("Control+a");
  await api("key","insert:():1");await api("key","right");await api("insert","x",1);
  assert.equal(await loc(".lab-editor .cm-line").first().textContent(),"()x");
  await api("backspace");assert.equal(await loc(".lab-editor .cm-line").first().textContent(),"()");
  await api("study","clear","Demo/main.py");assert.equal(await loc(".study-dialog").count(),0);
  assert.equal(await api("text"),sample);
  console.log("PASS narrow view, selected operation + code jump; accessory inserts/cursor/delete never edit hidden file");
  await p.keyboard.press("Control+a");
  await p.keyboard.insertText(Array.from({length:64},(_,i)=>"a = "+i).join("\n"));
  const observed=[];
  for(const [width,height,v,o] of [
    [375,311],[375,253],[860,680],[860,320],[860,674,308,12],[768,670,275,44],
    [1024,764,376,0],[1024,695],[520,318],[320,245],[375,610]]) {
    await screen(width,height,v,o);
    await assertBox(".lab-top .lab-close",(v??height)+(o??0));
    const r=await p.evaluate(()=>{
      const root=document.querySelector(".learn-root").getBoundingClientRect();
      const box=document.querySelector(".lab-editor").getBoundingClientRect();
      const run=document.querySelector(".lab-run").getBoundingClientRect();
      const c=document.getSelection();
      let y=-1, bottom=-1;
      if(c?.rangeCount){
        const rect=c.getRangeAt(0).getBoundingClientRect();
        y=rect.top;bottom=rect.bottom;
      }
      return {top:Math.round(root.top),end:Math.round(root.bottom),lines:Math.round(box.height/22),editTop:Math.round(box.top),editEnd:Math.round(box.bottom),y,bottom,
        right:run.right,focus:document.activeElement?.getAttribute("aria-label")};
    });
    console.log("GEOMETRY",width,height,v,o,JSON.stringify(r));
    assert.equal(r.focus,"练习代码");
    assert.ok(Math.abs(r.end-((v??height)+(o??0)))<2 && Math.abs(r.top-(o??0))<2);
    assert.ok(r.lines>=3 && r.right<=width+1 && r.y>=r.editTop-2 && r.bottom<=r.editEnd+2);
    observed.push(r);
  }
  console.log("PASS keyboard and pane changes",observed.length,"caret+run visible");
  await screen(860,663);
  await loc(".lab-editor .cm-content").focus();await p.keyboard.press("Control+a");
  await p.keyboard.type("heappu");
  const pick=loc(".lab-editor .cm-completionLabel").filter({hasText:/^heappush$/});
  await pick.waitFor();await p.waitForTimeout(130);
  await p.keyboard.press("Tab");
  assert.match(await loc(".lab-editor .cm-content").innerText(),/from heapq import heappush\s+heappush\(\)/);
  await loc(".lab-editor .py-signature").waitFor();
  await tap(".lab-tab-meta");await loc(".lab-notes textarea").fill("这里不是编辑器");
  await loc(".lab-notes textarea").press("Control+a");
  await api("key","insert:other");
  assert.equal(await loc(".lab-notes textarea").inputValue(),"这里不是编辑器");
  assert.equal(await api("text"),sample);
  await tap(".lab-close");
  assert.equal(messages.filter(m=>["changes","text"].includes(m.type)).length,0);
  console.log("PASS practice autocompletion + signatures; notes focus isolation");
},()=>"[]",()=>[],storage).catch(e=>{ console.error(e);process.exitCode=1; });
