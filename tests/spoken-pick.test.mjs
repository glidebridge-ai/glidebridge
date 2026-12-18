import test from 'node:test';
import assert from 'node:assert/strict';
import {spokenPick} from '../app/spoken-pick.mjs';

const colors=['Blue','Green','Orange'];

test('spokenPick: a whole spoken phrase picks one option by number, ordinal or name',()=>{
  for(const [said,want] of [['2',[1]],['Two.',[1]],['option 3',[2]],['the second one',[1]],['Glide, two',[1]],
    ['number one',[0]],['Green',[1]],['  "green"  ',[1]],['3rd',[2]],['Numpad 2',null],
    ['۲',[1]],['٣',[2]],['دومی',[1]],['گزینه ۲',[1]],['گزینه‌ی دوم',[1]],['شماره ۳',[2]],['يک',[0]],['گلاید، سه',[2]]])
    assert.deepEqual(spokenPick(said,colors),want,said);
});

test('spokenPick: anything else stays words for the model',()=>{
  for(const said of ['two more minutes','to','too','for','7','4','1 and 2','send it to Sam','','   ','نه','no','yes','the one',
    'two.'.repeat(30),'option','گزینه'])
    assert.equal(spokenPick(said,colors),null,said);
  assert.equal(spokenPick(5,colors),null);
  assert.equal(spokenPick('1',[]),null);
  assert.equal(spokenPick('1',null),null);
});

test('spokenPick: multi questions take several distinct options in option order',()=>{
  const abc=['A','B','C'];
  for(const [said,want] of [['one and three',[0,2]],['1, 3',[0,2]],['3 & 1',[0,2]],['یک و سه',[0,2]],['A and C',[0,2]],['two',[1]]])
    assert.deepEqual(spokenPick(said,abc,true),want,said);
  for(const said of ['1 and 1','four','one and four','one and','A or C'])
    assert.equal(spokenPick(said,abc,true),null,said);
});

test('spokenPick: an option text wins over a number, and a whole option with "and" stays whole',()=>{
  assert.deepEqual(spokenPick('two',['One','Three','Two']),[2]);
  assert.deepEqual(spokenPick('Save and close',['Save','Save and close','Cancel']),[1]);
  assert.deepEqual(spokenPick('Save and Close',['Save','Close'],true),[0,1]);
});
