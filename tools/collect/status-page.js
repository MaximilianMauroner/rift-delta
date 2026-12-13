const byId = id => document.getElementById(id);
let { sources, tiers } = JSON.parse(byId('snapshot').textContent);
const colors = ['#ffc879','#ef9093','#bd9aff','#85bcff','#69d9b8','#82cfd6','#eec57d','#b6c8df','#df9973','#ada2a2'];
const regional = ['#8bbcff','#dc9ce8','#f6b681','#74d6be'];
const format = n => n.toLocaleString('en-US');
const flow = byId('flow');
let period = '1h';
let selected = null;
let volumes;
let paused = matchMedia('(prefers-reduced-motion: reduce)').matches;

function orbit() {
  return '<svg viewBox="-25 -25 50 50" fill="none" stroke="currentColor" stroke-width=".7">' +
    Array.from({length: 24}, (_, i) => `<ellipse rx="22" ry="15" transform="rotate(${i * 7.5})"/>`).join('') + '</svg>';
}

function crest(index) {
  const sides = [8,6,5,4,6,4,8,6,5,4][index];
  const points = Array.from({length: sides * 2}, (_, i) => {
    const a = i * Math.PI / sides;
    const r = i % 2 ? 6 + index * .55 : 13;
    return `${Math.sin(a)*r},${-Math.cos(a)*r}`;
  }).join(' ');
  return `<svg viewBox="-23 -18 46 36" fill="none" stroke="currentColor">
    ${[2.2,1.9,1.6,1.3].map(scale => `<polygon points="${points}" transform="scale(${scale})" opacity=".22" stroke-width=".4"/>`).join('')}
    <polygon points="${points}" stroke-width="2"/><path fill="currentColor" d="M0 -5 4 0 0 5 -4 0Z"/></svg>`;
}

function render() {
  const counts = tiers.map(() => 0);
  volumes = {sources: [], tiers: tiers.map(() => 0)};
  byId('sources').replaceChildren();
  sources.forEach((source, i) => {
    const values = source.tiers[period];
    const total = Object.values(values).reduce((a,b) => a+b, 0);
    const included = selected === null || selected === i;
    const recent = source.tiers['5m'];
    const speed = Object.values(recent).reduce((a,b) => a+b, 0);
    volumes.sources.push(included ? speed : 0);
    if (included) tiers.forEach((tier,j) => {
      counts[j] += values[tier] || 0;
      volumes.tiers[j] += recent[tier] || 0;
    });
    const button = document.createElement('button');
    button.title = `${format(speed)} games in the last 5 minutes`;
    button.style.setProperty('--color', regional[i % regional.length]);
    button.setAttribute('aria-pressed', selected === i);
    button.className = 'source ' + source.level;
    const peak = Math.max(...source.hourly, 1);
    button.innerHTML = `${orbit()}<b></b><strong>${format(total)}</strong>
      <span>${format(source.pending)} queued</span><span>games</span>
      <div class="spark" title="Games per hour over the last 24 hours">
      ${source.hourly.map(n => `<i style="height:${100*n/peak}%"></i>`).join('')}</div>`;
    button.querySelector('b').textContent = source.name;
    button.onclick = () => {
      selected = selected === i ? null : i;
      render();
      byId('sources').children[i].focus({preventScroll:true});
    };
    byId('sources').append(button);
  });
  const sum = counts.reduce((a,b) => a+b, 0);
  byId('recent').textContent = `${format(volumes.sources.reduce((a,b) => a+b, 0))} games in 5 min`;
  byId('count').textContent = format(sum);
  byId('tiers').innerHTML = tiers.map((tier, i) =>
    `<div class="tier" title="${format(volumes.tiers[i])} games in the last 5 minutes" style="--color:${colors[i]}">${crest(i)}<b>${tier[0] + tier.slice(1).toLowerCase()}</b>
    <strong>${format(counts[i])}</strong><small>${(100*counts[i]/(sum || 1)).toFixed(1)}%</small></div>`).join('');
  byId('reset').hidden = selected === null;
  document.querySelectorAll('[data-period]').forEach(button => button.setAttribute('aria-pressed', button.dataset.period === period));
  draw();
}

function draw() {
  const {width:w, height:h, top} = flow.getBoundingClientRect();
  const x = w * .46, y = h / 2;
  const paths = [];
  function connect(node, start, end, incoming, volume) {
    const color = node.style.getPropertyValue('--color');
    const box = node.getBoundingClientRect();
    const edge = box.top + box.height / 2 - top;
    const [a,b] = incoming ? [edge,y] : [y,edge];
    const bend = (end-start)*.46;
    const path = offset => `M${start} ${a} C${start+bend} ${a+offset} ${end-bend} ${b-offset} ${end} ${b}`;
    const strands = incoming ? 6 : 3;
    paths.push(`<g stroke="${color}" fill="none" opacity="${volume ? 1 : .15}">`);
    for (let i=-strands;i<=strands;i++) {
      paths.push(`<path d="${path(i*(incoming ? 6 : 5))}" opacity=".68" stroke-width=".85"/>`);
    }
    paths.push(`<circle cx="${incoming ? start : end}" cy="${edge}" r="3" fill="${color}"/>`);
    if (volume) {
      const duration = 1 + 5 / (1 + volume / 10);
      paths.push(`<circle r="2.6" fill="white"><animateMotion path="${path(0)}" dur="${duration}s" begin="-${paths.length*.31}s" repeatCount="indefinite"/></circle>`);
    }
    paths.push('</g>');
  }
  for (const [id,incoming] of [['sources',true],['tiers',false]]) {
    const nodes = [...byId(id).children];
    const values = volumes[id];
    nodes.forEach((node,i) => connect(node,incoming ? 0 : x,incoming ? x : w,incoming,values[i]));
  }
  flow.innerHTML = paths.join('') + `<g transform="translate(${x} ${y}) scale(${Math.min(1,w/240)})" class="hub">
    ${[43,36,29,22].map((r,i) => `<path d="M0 -${r} ${r} 0 0 ${r} -${r} 0Z" opacity="${.18+i*.27}"/>`).join('')}
    <path d="M-10 7 0 -10 10 7H-3L0 2H2L0 -1 -5 7Z" fill="currentColor" stroke="none"/></g>`;
  motion();
}

function motion() {
  if (paused) flow.pauseAnimations();
  else flow.unpauseAnimations();
  byId('motion').textContent = paused ? '▷ Play' : 'Ⅱ Pause';
}
byId('motion').onclick = () => { paused = !paused; motion(); };
byId('reset').onclick = () => { selected = null; render(); };
document.querySelectorAll('[data-period]').forEach(button => {
  button.onclick = () => { period = button.dataset.period; render(); };
});
render();
new ResizeObserver(draw).observe(flow);
byId('theme').onclick = () => document.body.classList.toggle('light');
byId('reload').onclick = refresh;
const dialog = document.querySelector('dialog');
byId('key-open').onclick = () => dialog.showModal();
byId('close').onclick = () => dialog.close();
dialog.onclose = () => byId('key-form').reset();
let timer;
async function refresh() {
  const button = byId('reload');
  if (document.hidden || button.disabled) return;
  button.disabled = true;
  try {
    const response = await fetch('cgi-bin/snapshot', {
      cache: 'no-store', headers: {'X-Collector-Refresh': '1'}, signal: AbortSignal.timeout(25000)
    });
    if (!response.ok) throw new Error('Refresh failed');
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    const next = JSON.parse(page.getElementById('snapshot').textContent);
    const region = sources[selected]?.name;
    sources = next.sources;
    tiers = next.tiers;
    selected = sources.findIndex(source => source.name === region);
    if (selected < 0) selected = null;
    for (const selector of ['.health', 'time', '.totals', '.inventory', '.labels h3:first-child',
                            '.details', '.grid', 'footer', 'dialog > p:first-of-type']) {
      document.querySelector(selector).replaceWith(page.querySelector(selector));
    }
    byId('key-open').textContent = page.getElementById('key-open').textContent;
    render();
  } catch {
    const stamp = document.querySelector('time');
    if (!stamp.textContent.startsWith('Stale')) stamp.prepend('Stale · ');
  } finally {
    button.disabled = false;
  }
}

function watch() {
  clearInterval(timer);
  if (!document.hidden) {
    refresh();
    timer = setInterval(refresh, 30000);
  }
}
document.addEventListener('visibilitychange', watch);
watch();
document.getElementById('key-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('key-input'), out = document.getElementById('key-result');
  const submit = event.target.querySelector('button');
  submit.disabled = true;
  out.textContent = 'Checking the key with Riot...';
  try {
    const response = await fetch('cgi-bin/key', {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({key: input.value.trim()})});
    const body = await response.json();
    out.textContent = body.message;
    out.className = body.ok ? 'ok' : 'bad';
    if (body.ok) { input.value = ''; refresh(); }
  } catch (error) { out.textContent = 'Request failed: ' + error; out.className = 'bad'; }
  finally { submit.disabled = false; }
});
