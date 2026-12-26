// Regression cases use real CodeMirror input. No network or interpreter.
const run = require("./harness.cjs"), assert = require("node:assert/strict");
const examples = require("../src/editor/learning/examples.json");
const pass = (...s) => console.log("PASS", ...s);
const saved = { id:"mine", title:"交换模板", folder:"测试", language:"Python", trigger:"mine",
  code:'print("#{literal}")\nprint("你好")\n', stdin:"", expected:"", tags:"", cost:"", notes:"",
  archived:false, favorite:false, stage:0, updated:1, marks:[], ext:"py", origin:"" };
const store = () => JSON.stringify([[saved.id,1,JSON.stringify(saved)]]);
run(async ({p, api}) => {
  const q = s => p.locator(s), keys = async text => p.keyboard.type(text);
  const menu = ".cm-tooltip-autocomplete .cm-completionLabel";
  const label = name => q(menu).filter({ hasText:new RegExp("^" + name + "$") }).first();
  const confirm = async name => {
    try { await label(name).waitFor({timeout:4500}); }
    catch (e) { console.log("wanted", name, "saw", await q(menu).allTextContents()); throw e; }
    await p.waitForTimeout(115);
  };
  const pick = async name => {
    await confirm(name);
    await label(name).tap();
  };
  const input = async (name, code, add="", at=code.length, locked=false) => {
    console.log("INPUT", name, JSON.stringify(code), JSON.stringify(add), at);
    await api("open","Checks/" + name,code,locked);
    if(!name.endsWith(".py")) await q(".wb-language[data-ready=yes]").waitFor();
    const lines = code.slice(0,at).split("\n");
    await api("setCursor",lines.length,lines.at(-1).length+1);
    await q("#editor .cm-content").focus();
    await keys(add);
  };
  const expect = async result => assert.equal(await api("text"),result);
  const intro = '#!/usr/bin/python\n# -*- coding: utf-8 -*-\n"""doc\nstring"""\nfrom __future__ import (\n    annotations,\n)\n';
  await input("heap.py",intro + "heap = []\n","heappu");
  await pick("heappush");
  await expect(intro + "from heapq import heappush\nheap = []\nheappush()");
  assert.equal(await p.evaluate(()=>window.__editorView.state.selection.main.head),(await api("text")).length - 1);
  await api("command","undo");await expect(intro + "heap = []\nheappu");
  pass("auto import after shebang / multiline docstring / future; caret + single undo");
  await input("first.py","","bisect_l");await pick("bisect_left");
  await expect("from bisect import bisect_left\nbisect_left()");
  await input("alias.py","import heapq as h\n","heappu");await pick("heappush");
  await expect("import heapq as h\nh.heappush()");
  await input("named.py","from heapq import heappush\n","heappu");await pick("heappush");
  await expect("from heapq import heappush\nheappush()");
  await input("exists.py","a = []\n(a, 3)","heappu",7);await pick("heappush");
  await expect("from heapq import heappush\na = []\nheappush(a, 3)");
  await input("shadow.py","heappush = 4\n","heappu");await pick("heappush");
  await expect("heappush = 4\nheappush");
  pass("first-line import; aliases, shadowing and existing parentheses");
  await input("containers.py","from collections import deque as D\nwork = D()\nwork",".popl");
  await pick("popleft");await expect("from collections import deque as D\nwork = D()\nwork.popleft()");
  await input("fields.py","class Grid:\n    def __init__(self):\n        self.heights = []\n    def add(self, height):\n        self.heights",".app");
  await pick("append");assert.ok((await api("text")).endsWith("self.heights.append()"));
  await input("typed.py","def visit(rows: list[str]):\n    rows[0]",".spl");await confirm("split");
  await input("chain.py","input().strip().split()",".app");await confirm("append");
  await input("path.py","import sys as s\ns.stdin",".readl");await pick("readline");await p.keyboard.press("ArrowRight");await keys(".str");await confirm("strip");
  await input("dict.py","from collections import defaultdict\nfreq = defaultdict(int)\nfreq",".get");await confirm("get");
  await input("import.py","from collections import ","deq");await pick("deque");
  await expect("from collections import deque");
  pass("typed subscript, aliases, self.field, chained returns, module import without parens");
  const dictionary='score = {"answer": 42, "count": 2}\nscore["last_seen"] = 9\nscore[""]';
  await input("keys.py", dictionary, "la", dictionary.length-2);
  await pick("last_seen");await expect(dictionary.slice(0,-2)+'last_seen"]');
  await input("key2.py", dictionary, "ans", dictionary.length-2);
  await pick("answer");await expect(dictionary.slice(0,-2)+'answer"]');
  const shadow='score = {"answer": 42}\nscore = {}\nscore[""]';
  await input("gone.py", shadow, "ans", shadow.length-2);
  await p.waitForTimeout(400);assert.equal(await label("answer").count(),0);
  pass("string keys only inside actual dictionary subscripts, including assigned keys and reassignment");
  const fn = "def search(nums: list[int], target, hi=None):\n    return 0\n";
  await input("params.py",fn+"search([1, 3], )","ta",fn.length + "search([1, 3], ".length);
  await confirm("target=");
  assert.equal(await q(".py-signature strong").innerText(),"target");
  await pick("target=");
  await expect(fn+"search([1, 3], target=)");
  await keys("4, hi");await confirm("hi=");
  assert.equal(await label("target=").count(),0);
  await input("nested.py",fn+"search(sorted([3, 2]), ", "ta");await confirm("target=");
  assert.equal(await q(".py-signature strong").innerText(),"target");
  await input("signature.py","import sys\nsys.stdin.","rea");await pick("read");
  await q(".py-signature").filter({hasText:"Ctrl+D"}).waitFor();
  pass("signature help tracks nested arguments, keywords and EOF hint");
  await input("rev.py","","forr");await confirm("forr");await p.keyboard.press("Tab");
  assert.match(await api("text"),/^for i in range\(n - 1, -1, -1\):\n    /);
  await input("io.py","","readin");await pick("readints");
  await expect("a = list(map(int, input().split()))");
  await input("knowledge.py","","kb_bub");await pick("kb_bubble");
  await expect(examples[0].code.trimEnd());
  await input("own.py","if True:\n    ","kb_mi");await pick("kb_mine");
  await expect('if True:\n    print("#{literal}")\n    print("你好")');
  await api("command","undo");await expect("if True:\n    kb_mi");
  pass("reverse loop, readints, built-in and saved knowledge card with literal characters and indentation");
  // Fire in the first DOM turn of the open menu, not 115 ms later.
  // Otherwise an early Tab can accidentally run indentWithTab.
  for (const key of ["Tab","Enter"]) {
    await input("quick"+key+".py","");
    await p.evaluate(key => {
      const editor = document.querySelector("#editor .cm-content");
      window.quickResult = null;
      const observer = new MutationObserver(() => {
        const item = document.querySelector(".cm-tooltip-autocomplete [aria-selected=true] .cm-completionLabel");
        if (!item || item.textContent !== "kb_mine") return;
        observer.disconnect();
        const event = new KeyboardEvent("keydown",{key,code:key,cancelable:true,bubbles:true,keyCode:key==="Tab"?9:13});
        editor.dispatchEvent(event);
        window.quickResult = { key, handled:event.defaultPrevented };
      });
      observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["aria-selected"]});
    },key);
    await keys("kb_mi");
    await p.waitForFunction(()=>window.quickResult);
    assert.deepEqual(await p.evaluate(()=>window.quickResult),{ key, handled:true });
    await expect(key==="Tab" ? saved.code.trimEnd() : "kb_mi\n");
    if(key==="Tab"){await api("command","undo");await expect("kb_mi");}
  }
  await input("indent.py","");await p.keyboard.press("Tab");await expect("    ");
  await input("deliberate.py","","kb_mi");await confirm("kb_mine");
  await p.keyboard.press("Enter");await expect(saved.code.trimEnd());
  pass("instant Tab accepts once, first-tick Enter remains newline, Tab alone indents; deliberate Enter accepts");
  for (const [name,code,add,at] of [
    ["comment.py","# ","heappu"], ["string.py",'a = ""',"kb_bub",5], ["number.py","","4321"]]) {
    await input(name,code,add,at);
    await p.waitForTimeout(430);assert.equal(await q(menu).count(),0);
  }
  await input("locked.py","kb_bub","",6,true);await q(".wb-complete").tap();await p.waitForTimeout(400);
  assert.equal(await q(menu).count(),0);
  await input("notline.py","x = ","kb_bub");await p.waitForTimeout(400);
  assert.equal(await label("kb_bubble").count(),0);
  pass("no unsolicited comments/strings/numbers/read-only/expression knowledge insertions");
  for(const [name,source,keysToType,key] of [
    ["map.cpp","std::map<int,int> freq;\nfreq",".fin","find"],
    ["pq.cpp","std::priority_queue<int> pq;\npq",".to","top"],
    ["lookup.java","HashMap<String, Integer> cnt = new HashMap<>();\ncnt",".getO","getOrDefault"],
    ["names.go","package main\nstrings",".Sp","Split"],
  ]) {
    await input(name,source,keysToType);await confirm(key);
  }
  pass("C++ map and priority_queue, Java HashMap and Go strings");
},()=>"[]",()=>[],store).catch(e=>{ console.error(e);process.exitCode=1; });
