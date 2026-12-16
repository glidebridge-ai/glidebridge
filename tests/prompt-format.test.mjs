import test from 'node:test';
import assert from 'node:assert/strict';
import {instructions} from '../app/tools.mjs';

// The Output rules must name only formats that ui/ui.js (formatReply) renders.
test('output rules teach the rendered Markdown subset and its limits',()=>{
  const main=instructions(false);
  const output=main.slice(main.indexOf('## Output'));
  assert.match(output,/\| File \| Size \|[\s\S]*\|---\|--:\|/,'table example with separator row');
  assert.match(output,/```powershell/,'fenced code with a language tag');
  assert.match(output,/\[label\]\(https:\/\/example\.com\/page\)/,'https link syntax');
  assert.match(output,/- \[ \][\s\S]*- \[x\]/,'checklists');
  assert.match(output,/hands-free mode, write plain sentences/i);
  assert.match(output,/```mermaid block[\s\S]*flowchart LR[\s\S]*sequenceDiagram/,'mermaid diagrams with the type on the first line');
  assert.match(output,/A\["Read file \(UTF-8\)"\] --> B\{"Valid\?"\}/,'quoted labels example');
  assert.match(output,/Not supported: HTML, images and math\./);
  assert.doesNotMatch(output,/rendered diagrams|shows only its source/);
  assert.match(output,/fenced block labeled suggestion/);
});
