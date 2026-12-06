const words = name => String(name || '').toLocaleLowerCase('ru').replace(/ё/g, 'е')
  .match(/[\p{L}\d]+/gu)?.sort() || [];
const number = value => String(value || '').trim().toUpperCase().replace(/^\u2116\s*/, '');

function distance(a, b) {
  const cells = Array.from({length:a.length+1}, (_, i) => [i]);
  cells[0] = Array.from({length:b.length+1}, (_, i) => i);
  for (let i=1;i<=a.length;i++) for (let j=1;j<=b.length;j++) {
    cells[i][j] = Math.min(cells[i-1][j]+1,cells[i][j-1]+1,cells[i-1][j-1]+Number(a[i-1]!==b[j-1]));
    if(i>1&&j>1&&a[i-1]===b[j-2]&&a[i-2]===b[j-1])
      cells[i][j]=Math.min(cells[i][j],cells[i-2][j-2]+1);
  }
  return cells[a.length][b.length];
}

function nameDistance(a,b) {
  const left=words(a),right=words(b);
  if(left.length!==right.length||left.length<2)return Infinity;
  return Math.min(distance(left.join(' '),right.join(' ')),distance(left.join(' '),[...right].reverse().join(' ')));
}

export function suggestMatches(protocol, candidates) {
  if(!protocol)return [];
  const bib=number(protocol.number);
  return candidates.map(candidate=>{
    const sameNumber=!!bib&&bib===number(candidate.number);
    const difference=nameDistance(protocol.name,candidate.name);
    const nameMatches=difference===0;
    const possibleTypo=difference>0&&difference<=(String(protocol.name).length>=13?2:1);
    const rank=sameNumber&&nameMatches?0:nameMatches?1:sameNumber?2:possibleTypo?3:Infinity;
    return {candidate,sameNumber,nameMatches,possibleTypo,rank,difference};
  }).filter(match=>Number.isFinite(match.rank))
    .sort((a,b)=>a.rank-b.rank||a.difference-b.difference||a.candidate.name.localeCompare(b.candidate.name,'ru'));
}
