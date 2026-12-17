// Thinking level (reasoning effort). Only these values are ever offered or sent; the listing's agent-orchestration levels (ultra, persistent) are dropped.
export const EFFORTS=['minimal','low','medium','high','xhigh','max'];
export const effort=v=>EFFORTS.includes(v)?v:undefined;
export const effortList=list=>Array.isArray(list)?EFFORTS.filter(e=>list.includes(e)):[];
// Level for a request kind: 'chat' = the user's choice for this model, 'low' = hands-free and workers, 'summary' = low, else minimal. Undefined = Auto (send nothing).
export function levelFor(model,kind,choice){
  const levels=model?.reasoning?.levels;
  if(!levels?.length)return undefined;
  if(kind==='low')return levels.includes('low')?'low':undefined;
  if(kind==='summary')return ['low','minimal'].find(l=>levels.includes(l));
  return levels.includes(choice)?choice:undefined;
}
