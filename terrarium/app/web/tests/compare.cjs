// Full Python/wasm sample run. Files never leave Playwright's localhost routes.
const run=require("./harness.cjs"), assert=require("node:assert/strict");
const lessons=require("../src/editor/learning/examples.json");
const rows=new Map();
const learning=({action,id,revision,body})=>{
  if(action==="library.list")return JSON.stringify([...rows.values()]);
  const r=rows.get(id)?.[1]||0;
  assert.equal(r,+revision);
  rows.set(id,[id,r+1,body]);return String(r+1);
};
run(async({p,api,sample})=>{
  const q=s=>p.locator(s), tap=s=>q(s).first().tap(), btn=s=>p.getByRole("button",{name:s,exact:true}).first().tap();
  const shots=process.env.LEARN_SHOTS;
  const snap=async n=>{if(shots)await p.screenshot({path:shots+"/"+n+".png"})};
  const suite=async()=>{
    await tap(".lab-suite");
    await q(".lab-matrix,.lab-failure").waitFor({timeout:25000});
    if(await q(".lab-failure").count())throw Error(await q(".lab-failure").textContent());
  };
  await p.emulateMedia({reducedMotion:"reduce"});
  await p.setViewportSize({width:1090,height:724});
  await tap(".wb-library");
  let n=0;
  for (const ex of lessons) {
    await tap('.lab-entry[data-id="'+ex.id+'"]');
    await suite();
    const seen=await q(".lab-test").evaluateAll(nodes=>nodes.map(e=>({
      cells:[...e.querySelectorAll(".lab-test-row > *")].slice(0,3).map(n=>n.textContent),
      status:e.querySelector("summary").dataset.status,
      output:e.querySelector("summary code").textContent
    })));
    console.log("CASE",ex.id,JSON.stringify(seen));
    assert.equal(seen.length,ex.cases.length);
    for(let i=0;i<ex.cases.length;i++){
      assert.equal(seen[i].cells[0],ex.cases[i].label);
      assert.equal(seen[i].status,"通过");
      assert.equal(seen[i].output,ex.cases[i].expected);
      n++;
    }
    if(ex.id==="bubble"){
      assert.deepEqual(seen.map(r=>r.cells.slice(1)),[["10","7"],["4","0"],["10","10"],["10","6"]]);
      await snap("matrix");
      await q(".lab-test").nth(1).locator("button").tap();
      await q(".lab-player").waitFor({timeout:16000});
      assert.equal(await q(".lab-input textarea").inputValue(),"1 2 3 4 5");
      await btn("跳到结尾");
      assert.equal(await q(".lab-report").getAttribute("data-pass"),"true");
    }
    await tap(".lab-back");
  }
  console.log("PASS real 3.14 Python",lessons.length,"lessons",n,"cases + row replay");
  await tap(".lab-entry[data-id=bubble]");
  await tap(".lab-add");
  await q(".lab-sheet input").first().fill("自定义负数");
  await q(".lab-sheet textarea").nth(0).fill("0 -3 9");
  await q(".lab-sheet textarea").nth(1).fill("-3 0 9");
  await btn("保存样例");
  await suite();
  assert.equal(await q(".lab-test").count(),5);
  assert.equal(await q(".lab-test summary").last().getAttribute("data-status"),"通过");
  await tap(".lab-back");
  await tap(".lab-entry[data-id=bubble]");
  assert.equal(await q(".lab-input textarea").inputValue(),"0 -3 9");
  await tap(".lab-tab-meta");
  await tap(".lab-test-list button");
  await q(".lab-sheet textarea").nth(1).fill("0 -3 9");
  await btn("保存样例");
  await suite();
  assert.equal(await q(".lab-test summary").last().getAttribute("data-status"),"不符");
  assert.equal(await q(".lab-test summary").first().getAttribute("data-status"),"通过");
  await q(".lab-editor .cm-content").focus();
  await p.keyboard.press("Control+a");await p.keyboard.insertText("print(42)");
  assert.equal(await q(".lab-matrix").count(),0);
  await suite();
  assert.equal(await q(".lab-test summary[data-status=不符]").count(),5);
  assert.deepEqual(await q(".lab-test summary code").allTextContents(),Array(5).fill("42"));
  await tap(".lab-close");
  assert.equal(await api("text"),sample);
  console.log("PASS saved custom sample, reopen + edit, comparison invalidation, real changed code on all five inputs");
},()=>"[]",()=>[],learning).catch(e=>{console.error(e);process.exitCode=1});
