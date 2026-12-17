/*!
 * swimlane.js — スイムレーン図 レンダリングライブラリ
 * https://tossie85.site/tools/swimlane-gui-studio.html （GUIで組み立てるビルダーツール本体）
 *
 * .swim 記法のテキストからスイムレーン図（業務フロー図）のSVGを生成する。
 * このファイル自体はレンダラーのみで、GUIビルダーは含まない。
 * 外部依存なし。ブラウザ・Node.js のどちらからも読み込める。
 *
 * 使い方:
 *   <script src="swimlane.js"></script>
 *   <div id="diagram"></div>
 *   <script>
 *     Swimlane.renderTo('#diagram', `swimlane
 *     title "受注フロー"
 *     direction LR
 *
 *     lane sales "営業部"
 *     node n1 "申込を受ける" lane=sales shape=start
 *     node n2 "内容を確認"   lane=sales
 *
 *     n1 -> n2 "確認依頼"
 * `);
 *   </script>
 *
 * API:
 *   Swimlane.render(code)      -> { ok, svg, width, height, errors, state }
 *   Swimlane.renderTo(el, code) -> render() と同じ戻り値。elに直接SVGを描画する
 *   Swimlane.parse(code)        -> { state, errors }        .swim → 状態オブジェクト
 *   Swimlane.generate(state)    -> string                    状態オブジェクト → .swim
 *
 * ライセンス: このサイト内での利用と同条件（自由に組み込み・改変可）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.Swimlane = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

function emptyState(){
  return {
    title: '',
    direction: 'TB',
    lanes: [],       // { id, label, color }
    phases: [],      // { id, label }
    nodes: [],       // { id, label, laneId, phaseId, shape, color }
    links: [],       // { from, to, label, style }
  };
}
const SHAPES = [
  { v:'process',  label:'処理（四角）' },
  { v:'start',    label:'開始（角丸）' },
  { v:'end',      label:'終了（角丸）' },
  { v:'decision', label:'判断（ひし形）' },
  { v:'io',       label:'入出力（平行四辺形）' },
  { v:'startdot', label:'開始点（●）' },
  { v:'enddot',   label:'終了点（◉）' },
];
/* 開始/終了の「●」。状態遷移図の [*] にあたるもので、他の図形より小さく描く */
const DOT_SHAPES = ['startdot','enddot'];
const DOT_SIZE = 26;
/* ●と接続先ノードの間隔。
   矢印の棒（矢じり約7px＋軸）が見えるだけでなく、●のラベル（●の真下に添える）が
   次のノードに貼り付かない長さにする。20pxだとラベルの下端とノードの上端が7pxしか
   空かず、「引合」と「見積を出す」が1つの塊に見えていた。 */
const DOT_GAP = 34;
const DOT_SLOT = DOT_SIZE + DOT_GAP;
/* ●に添えた名前の箱。●の真下に、中央を揃えて置く。描画・配置・ラベルの避け先で同じものを使う */
const dotNameBox = (b)=>{
  if(!isDot(b.node.shape) || !b.node.label) return null;
  const w = labelPixelWidth(b.node.label);
  return { x: b.x + b.w / 2 - w / 2, y: b.y + b.h, w, h: LABEL_BOX_H };
};
const NAME_RUN = 14;   // 名前の箱の下端から、その下を横に走る線まで。矢じり7px＋棒
const isDot = (shape)=> DOT_SHAPES.includes(shape);
/* 線種と、それを書くための記法。線が1本なら実線、2本なら破線。`=` にすると太くなる。
   Mermaid のフローチャートでは `-->` が実線・`==>` が太い実線だが、こちらは
   swimlane 記法の中での規則性を採るので、どちらも逆の意味になる。
   SGS は線種セレクトと接続一覧をこの一覧から作るので、記法も一緒に持たせる。 */
const LINK_STYLES = [
  { v:'solid',       label:'実線',     arrow:'->'  },
  { v:'dashed',      label:'破線',     arrow:'-->' },
  { v:'thick',       label:'太い実線', arrow:'=>'  },
  { v:'thickDashed', label:'太い破線', arrow:'==>' },
];
const LINK_DEFAULT_STYLE = LINK_STYLES[0];
/* 接続行を読む正規表現と、連鎖を見つけるための正規表現。長い記法から試す必要がある。
   上の LINK_STYLES と食い違わないことは test/roundtrip.test.js で見ている */
const LINK_ARROW_RE = /(==>|=>|-->|->)/;
const arrowOfStyle = (style)=> (LINK_STYLES.find(s=>s.v === style) || LINK_DEFAULT_STYLE).arrow;
const styleOfArrow = (arrow)=> (LINK_STYLES.find(s=>s.arrow === arrow) || LINK_DEFAULT_STYLE).v;
const isThickLink  = (style)=> style === 'thick' || style === 'thickDashed';
const isDashedLink = (style)=> style === 'dashed' || style === 'thickDashed';
/* 線の既定色。color を指定しなかったときはこれで描く */
const LINK_COLOR = '#42506B';
/* レーンの上に引くフェーズの境目の色。帯の枠（#B9C7DA）より薄くして、
   図形や線より手前に出てこないようにする */
const PHASE_RULE = '#D3E1EF';
/* フェーズを1つおきに沈める濃さ。隣り合う帯の色差が CIEDE2000 でおよそ 1.2 になる。
   「言われれば分かる」程度で、図の印象は変えない（2026-11-29 に20色で測って決めた）。 */
const PHASE_STRIPE = 0.025;
function esc(s){
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function quote(s){
  return '"' + String(s == null ? '' : s).replace(/\\/g,'\\\\').replace(/"/g,'\\"') + '"';
}
/* 接続ラベルのおおよその表示幅（px）。ラベル背景の白丸角パネルの実際の幅と合わせて使う。
   全角文字は半角の約2倍として概算する（等幅ではないので目安値）。 */
/* 接続ラベルの白い箱の高さ。描画と間隔の計算で同じ値を使う */
const LABEL_BOX_H = 18;
function labelPixelWidth(label){
  return [...String(label || '')].reduce((n, ch) => n + (/[\x00-\xff]/.test(ch) ? 6 : 11), 0) + 10;
}
/* 接続ラベルが「流れの向き」に要する大きさ（px）。
   LR では文字の長さがそのまま効くが、TB では箱の高さ（18px）しか要らない。
   ここを取り違えると、長いラベルが1つあるだけでフェーズ全体の段が間延びする。 */
function labelMainExtent(label, dir){
  return dir === 'LR' ? labelPixelWidth(label) + 16 : LABEL_BOX_H + 20;
}

/* 見出し（レーン名・フェーズ名）のおおよその表示幅（px）。
   太字なので、全角はフォントサイズとほぼ同じ幅、半角はその約6割として概算する。 */
function headerTextWidth(label, fontSize){
  const f = fontSize || 12.5;
  return [...String(label || '')].reduce((n, ch)=> n + (/[\x00-\xff]/.test(ch) ? f * 0.58 : f), 0);
}
/* 幅が決まっている見出し（左の列）で使える行数。帯が厚いほど多く折り返せる。
   行数を固定にすると、長い名前が「…」で削られて読めなくなるため帯の厚みから決める。 */
function headerLines(size){
  return Math.max(2, Math.floor((size - 8) / 15));
}
function generateCode(state){
  const lines = ['swimlane'];
  if(state.title) lines.push('title ' + quote(state.title));
  lines.push('direction ' + state.direction);
  if(state.lanes.length){
    lines.push('');
    state.lanes.forEach(l=>{
      /* 標準は color=。読み込んだのが昔の形（末尾の16進）だったときだけ、その形で
         書き戻す（colorForm）。GUI が組んだ state には colorForm が無いので標準の形で
         出す。`color=#RRGGBB` は昔のバージョンでも色として読めるので、これで困らない。 */
      const form = l.colorForm === 'bare' ? 'bare' : 'attr';
      const color = l.color ? (form === 'attr' ? ' color=' + l.color : ' ' + l.color) : '';
      lines.push(`lane ${l.id} ${quote(l.label)}${color}`);
    });
  }
  if(state.phases.length){
    lines.push('');
    state.phases.forEach(p=> lines.push(`phase ${p.id} ${quote(p.label)}`));
  }
  if(state.nodes.length){
    lines.push('');
    state.nodes.forEach(n=>{
      const attrs = [];
      if(n.laneId)  attrs.push('lane=' + n.laneId);
      if(n.phaseId) attrs.push('phase=' + n.phaseId);
      if(n.shape && n.shape !== 'process') attrs.push('shape=' + n.shape);
      if(n.color) attrs.push('color=' + n.color);
      lines.push(`node ${n.id} ${quote(n.label)}${attrs.length ? ' ' + attrs.join(' ') : ''}`);
    });
  }
  if(state.links.length){
    lines.push('');
    state.links.forEach(e=>{
      const attrs = [];
      if(e.color) attrs.push('color=' + e.color);
      lines.push(`${e.from} ${arrowOfStyle(e.style)} ${e.to}`
        + (e.label ? ' ' + quote(e.label) : '')
        + (attrs.length ? ' ' + attrs.join(' ') : ''));
    });
  }
  if(!state.lanes.length && !state.nodes.length){
    lines.push('');
    lines.push('# 左のフォームからレーンと図形を追加してください');
  }
  // 1行目 (swimlane) はキーワードなのでそのまま。Mermaid の記法に合わせて2行目以降を
  // インデントする（空行はそのまま）。見た目だけの調整で、parseCode は各行を trim して
  // 読むため、字下げの有無は解析結果に影響しない。
  return lines
    .map((ln, i) => (i === 0 || ln === '') ? ln : '    ' + ln)
    .join('\n');
}
/* CSS の色名。SVG はこの名前をそのまま解釈するので変換は要らず、書き間違いを
   見つけるためだけに持つ（`color=rde` のような値が黙って図に入らないように）。 */
const CSS_COLOR_NAMES = new Set((
  'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue ' +
  'blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk ' +
  'crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki ' +
  'darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen ' +
  'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue ' +
  'dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite ' +
  'gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki ' +
  'lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan ' +
  'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen ' +
  'lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen ' +
  'magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen ' +
  'mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream ' +
  'mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid ' +
  'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum ' +
  'powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown ' +
  'seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen ' +
  'steelblue tan teal thistle tomato transparent turquoise violet wheat white whitesmoke yellow ' +
  'yellowgreen').split(' '));

/* 色として受け付ける値か。通れば書かれたまま返し、通らなければ null を返す。
     ・16進   #RGB / #RGBA / #RRGGBB / #RRGGBBAA
     ・色名   CSS の名前（大文字小文字は問わない。小文字に揃えて返す）
     ・関数形 rgb() hsl() など。空白を含まないものだけ（記法がトークンを空白で割るため）
   色名を解決せずそのまま通すのは、SVG の属性に入れればブラウザが解釈するため。
   Node で図を作るときも、値を書き出すだけなので変換は要らない。 */
function normalizeColor(value){
  const v = String(value == null ? '' : value).trim();
  if(!v) return '';
  if(/^#([0-9A-Fa-f]{3,4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(v)) return v;
  if(CSS_COLOR_NAMES.has(v.toLowerCase())) return v.toLowerCase();
  if(/^(rgb|rgba|hsl|hsla)\([^()\s]*\)$/i.test(v)) return v;
  return null;
}

function parseCode(text){
  const next = emptyState();
  const errors = [];
  const lines = String(text || '').split('\n');

  // "..." で囲まれたラベルを取り出しつつ、残りをトークンに分ける
  const takeLabel = (rest) => {
    const m = rest.match(/"((?:[^"\\]|\\.)*)"/);
    if(!m) return { label:'', rest };
    const label = m[1].replace(/\\(["\\])/g, '$1');
    return { label, rest: rest.slice(0, m.index) + ' ' + rest.slice(m.index + m[0].length) };
  };

  lines.forEach((raw, i)=>{
    const line = raw.trim();
    if(!line || line.startsWith('#') || line === 'swimlane') return;
    const lineNo = i + 1;

    if(/^title\b/.test(line)){ next.title = takeLabel(line).label; return; }
    if(/^direction\b/.test(line)){
      // フローチャートに合わせた表記。TD は TB の別名として受け付ける
      const d = (line.split(/\s+/)[1] || '').toUpperCase();
      next.direction = (d === 'TB' || d === 'TD') ? 'TB' : 'LR';
      return;
    }
    if(/^lane\b/.test(line)){
      const { label, rest } = takeLabel(line);
      const tok = rest.split(/\s+/).filter(Boolean);
      const id = tok[1];
      if(!id){ errors.push(`${lineNo}行目: lane のIDがありません`); return; }
      /* 色は `color=`（16進でも色名でも可）を正とし、無ければ昔からの
         「行のどこかに書いた16進」を読む。どちらで書かれたかを colorForm に控え、
         generate で同じ形に書き戻す（既存の .swim が書き換わらないように）。
         位置指定の16進は昔からの書き方なので、ここでは検証せず素通しする。 */
      const attr = {};
      tok.slice(2).forEach(t=>{
        const eq = t.indexOf('=');
        if(eq > 0) attr[t.slice(0, eq)] = t.slice(eq + 1);
      });
      let color = '', colorForm = 'bare';
      if(attr.color != null){
        const c = normalizeColor(attr.color);
        if(c === null){ errors.push(`${lineNo}行目: 色として読めません → color=${attr.color}`); return; }
        color = c; colorForm = 'attr';
      }else{
        color = (rest.match(/#[0-9A-Fa-f]{3,8}/) || [])[0] || '';
      }
      next.lanes.push({ id, label: label || id, color, colorForm });
      return;
    }
    if(/^phase\b/.test(line)){
      const { label, rest } = takeLabel(line);
      const id = rest.split(/\s+/).filter(Boolean)[1];
      if(!id){ errors.push(`${lineNo}行目: phase のIDがありません`); return; }
      next.phases.push({ id, label: label || id });
      return;
    }
    if(/^node\b/.test(line)){
      const { label, rest } = takeLabel(line);
      const tok = rest.split(/\s+/).filter(Boolean);
      const id = tok[1];
      if(!id){ errors.push(`${lineNo}行目: node のIDがありません`); return; }
      const attr = {};
      tok.slice(2).forEach(t=>{
        const eq = t.indexOf('=');
        if(eq > 0) attr[t.slice(0, eq)] = t.slice(eq + 1);
      });
      const shape = attr.shape || 'process';
      const nodeColor = normalizeColor(attr.color);
      if(nodeColor === null){ errors.push(`${lineNo}行目: 色として読めません → color=${attr.color}`); return; }
      next.nodes.push({
        id, label: isDot(shape) ? label : (label || id),
        laneId: attr.lane || '', phaseId: attr.phase || '',
        shape, color: nodeColor,
      });
      return;
    }
    // 接続: A -> B "ラベル" / A --> B / A => B / A ==> B / A -> B color=#D32F2F
    // 1つめを控えめ(\S+?)にする。欲張りだと `A-->B` の from が `A-` になり、
    // 線種も破線ではなく実線になっていた（空白を入れた `A --> B` だけが正しく読めていた）。
    const link = line.match(/^(\S+?)\s*(==>|=>|-->|->)\s*(\S+)(.*)$/);
    if(link){
      const tail = takeLabel(link[4] || '');
      // `A -> B -> C` は from=A, to=B になり残りが黙って捨てられていた。はっきり断る
      if(LINK_ARROW_RE.test(tail.rest)){
        errors.push(`${lineNo}行目: 1行でつなげるのは2つまでです → ${line}`);
        return;
      }
      const attr = {};
      tail.rest.split(/\s+/).filter(Boolean).forEach(t=>{
        const eq = t.indexOf('=');
        if(eq > 0) attr[t.slice(0, eq)] = t.slice(eq + 1);
      });
      const linkColor = normalizeColor(attr.color);
      if(linkColor === null){ errors.push(`${lineNo}行目: 色として読めません → color=${attr.color}`); return; }
      next.links.push({
        from: link[1], to: link[3],
        label: tail.label,
        style: styleOfArrow(link[2]),
        color: linkColor,
      });
      return;
    }
    errors.push(`${lineNo}行目: 解釈できない行です → ${line}`);
  });

  // 参照の整合性チェック
  const laneIds = next.lanes.map(l=>l.id);
  const phaseIds = next.phases.map(p=>p.id);
  const nodeIds = next.nodes.map(n=>n.id);
  next.nodes.forEach(n=>{
    if(n.laneId && !laneIds.includes(n.laneId)) errors.push(`node ${n.id}: レーン ${n.laneId} が見つかりません`);
    if(n.phaseId && !phaseIds.includes(n.phaseId)) errors.push(`node ${n.id}: フェーズ ${n.phaseId} が見つかりません`);
  });
  next.links.forEach(e=>{
    if(!nodeIds.includes(e.from)) errors.push(`接続 ${e.from} → ${e.to}: ${e.from} が見つかりません`);
    if(!nodeIds.includes(e.to)) errors.push(`接続 ${e.from} → ${e.to}: ${e.to} が見つかりません`);
  });
  return { state: next, errors };
}
const LAYOUT = {
  laneHeaderW: 132,   // レーン名の帯（LR時は左、TB時は上）
  phaseHeaderH: 38,   // フェーズ名の帯
  nodeW: 168, nodeH: 58,
  gapMain: 34,        // フェーズとフェーズの間隔
  phasePad: 17,       // フェーズ帯の内側の余白（隣の帯と gapMain を分け合った分と同じ値）
  gapInner: 22,       // 同じフェーズ内で流れ方向に並べるときの間隔
  gapCross: 18,       // レーンを横切る向き（分岐で枝を並べたとき）の間隔
};
/* 循環している経路の中から「戻りの1本」（DFSの後退辺）だけを見つける。
   循環に関わるリンクを全部よけてしまうと前後関係の手がかりまで消えてしまい、
   入口のノードが出口のノードより後ろに並ぶ（例: n18→n19→n20→n18 で n20 が先頭に来る）。
   戻りの1本だけを外せば、残りのリンクで 入口→…→出口 の順番が正しく決まる。 */
function findBackEdges(ids, links, orderOf, hasOuterPred){
  const idSet = ids instanceof Set ? ids : new Set(ids);
  const list = [...idSet];
  const out = new Map(list.map(id=> [id, []]));
  const indeg = new Map(list.map(id=> [id, 0]));
  const back = new Set();
  links.forEach(e=>{
    if(!idSet.has(e.from) || !idSet.has(e.to)) return;
    if(e.from === e.to){ back.add(e.from + '' + e.to); return; }   // 自分自身への線は常に戻り
    out.get(e.from).push(e.to);
    indeg.set(e.to, indeg.get(e.to) + 1);
  });
  // DFSの起点は「入口らしい順」に選ぶ。
  //   1. 入ってくる線が無いノード（明らかな起点）
  //   2. 外（別セル/別レーン/●）から入ってくるノード（循環の入口）
  //   3. それ以外は元の並び順
  const rootRank = (id)=> indeg.get(id) === 0 ? 0 : (hasOuterPred(id) ? 1 : 2);
  const roots = list.slice().sort((a, b)=> (rootRank(a) - rootRank(b)) || (orderOf(a) - orderOf(b)));
  const mark = new Map();   // 1=探索中 2=探索済み
  const visit = (u)=>{
    mark.set(u, 1);
    out.get(u).forEach(v=>{
      const m = mark.get(v) || 0;
      if(m === 1) back.add(u + '' + v);   // 探索中のノードへ戻る＝循環の戻り
      else if(m === 0) visit(v);
    });
    mark.set(u, 2);
  };
  roots.forEach(id=>{ if(!mark.get(id)) visit(id); });

  /* 上の探索は、枝の1本を奥まで下ってから次の枝を見る。そのため差し戻しが同じ輪の何か所かへ
     返る図では、「表を作る→まとめる」のような前向きの線まで戻りに数えてしまい、並び順が逆になる
     （まとめた後の判定から 図・表・文章 のそれぞれへ差し戻す図で起きていた）。
     そこで輪（互いに行き来できるかたまり）ごとに「後に書いたノードから先に書いたノードへの線」を
     戻りとする案も作り、無理の少ない方を採る。比べるのは次の2つで、先のものを優先する。
       1. 入口でもないのに、前に何も無くなるノードの数（輪の途中が先頭に来てしまう）
       2. 戻りにする線の数 */
  const key = (e)=> e.from + '' + e.to;
  const reach = new Map(list.map(id=>{
    const seen = new Set(), st = out.get(id).slice();
    while(st.length){ const u = st.pop(); if(!seen.has(u)){ seen.add(u); st.push(...out.get(u)); } }
    return [id, seen];
  }));
  const done = new Set();
  list.forEach(id=>{
    if(done.has(id) || !reach.get(id).has(id)) return;
    const loop = new Set(list.filter(v=> v === id || (reach.get(id).has(v) && reach.get(v).has(id))));
    loop.forEach(v=> done.add(v));
    const inner = links.filter(e=> e.from !== e.to && loop.has(e.from) && loop.has(e.to));
    const entry = new Set([...loop].filter(v=> hasOuterPred(v)
      || links.some(e=> e.to === v && idSet.has(e.from) && !loop.has(e.from))));
    const badness = (isBack)=>{
      const kept = new Set(inner.filter(e=> !isBack(e)).map(e=> e.to));
      const heads = entry.size ? [...loop].filter(v=> !entry.has(v) && !kept.has(v)).length : 0;
      return [heads, new Set(inner.filter(isBack).map(key)).size];
    };
    const byWriting = (e)=> orderOf(e.to) < orderOf(e.from);
    const a = badness(e=> back.has(key(e))), b = badness(byWriting);
    if(b[0] > a[0] || (b[0] === a[0] && b[1] > a[1])) return;
    inner.forEach(e=>{ if(byWriting(e)) back.add(key(e)); else back.delete(key(e)); });
  });
  return back;
}

/* lanePad / laneLead は、レーンの端の余白を広げる指定（laneId -> px）。
   lanePad は奥側（TB=右 / LR=下）の余白の大きさ、laneLead は手前側（TB=左 / LR=上）に足す分。 */
function computeLayout(state, lanePad, laneLead, dotsFitted){
  const L = LAYOUT;
  const dir = state.direction;
  /* 流れ方向の辺から3本以上出るノードの先は、線が順に折れていく場所が要る。
     ラベルの分だけだと、ラベルがほかの線の折れ曲がりに重なって行き先が読めなくなる。
     ひし形は4本まで左右の角にも分けるので、その分を引いて数える。 */
  const fanRoom = (e)=>{
    const n = state.links.filter(q=> q.from === e.from && q.to !== e.from).length;
    const src = state.nodes.find(q=> q.id === e.from);
    const m = src && src.shape === 'decision' && n <= 4 ? n - 1 : n;
    return m < 3 ? 0 : dir === 'LR' ? 10 + m * TRACK_SEP : (m - 1) * TRACK_SEP;
  };
  const lanes = state.lanes;
  // フェーズ未定義でもノードだけで描けるよう、暗黙の1フェーズを用意する
  const phases = state.phases.length ? state.phases : [{ id:'__all', label:'' }];
  const hasPhaseHeader = state.phases.length > 0;

  // 開始/終了の●は、接続先ノードの隣（開始=左/上、終了=右/下）へ後から揃えて置く。
  // グリッドの列には入れないので、●のせいで列がずれて矢印が遠回りするのを防げる。
  // 相手が複数あるとき用の到達判定（from から to へ前向きに行けるか。skip のノードは通らない）
  const outAdj = new Map();
  state.links.forEach(e=>{
    if(!outAdj.has(e.from)) outAdj.set(e.from, []);
    outAdj.get(e.from).push(e.to);
  });
  const canReachFwd = (from, to, skip)=>{
    const seen = new Set([skip, from]);
    const stack = (outAdj.get(from) || []).slice();
    while(stack.length){
      const cur = stack.pop();
      if(cur === to) return true;
      if(seen.has(cur)) continue;
      seen.add(cur);
      (outAdj.get(cur) || []).forEach(v=> stack.push(v));
    }
    return false;
  };
  const anchorNodeOf = (dot)=>{
    const partnerIds = dot.shape === 'startdot'
      ? state.links.filter(e=> e.from === dot.id).map(e=> e.to)
      : state.links.filter(e=> e.to === dot.id).map(e=> e.from);
    const cands = [];
    partnerIds.forEach(id=>{
      const a = state.nodes.find(n=> n.id === id);
      if(a && !isDot(a.shape) && !cands.includes(a)) cands.push(a);   // 相手も●なら揃えようがない
    });
    if(!cands.length) return null;   // 揃える相手がいないのでグリッドに残す
    /* 相手が複数あるときは、流れのいちばん端のノードへ揃える。
       終了●は最後のノード、開始●は最初のノード。
       先に書かれた相手に揃えていた頃は、判定から直接終了●へ引いた図
       （n7 -> n8, n7 -> end, n8 -> end）で ●が n7 の真下＝n8 と重なる位置に置かれ、
       重なり解消で横へ逃げて「前のノードの左肩」に出てしまっていた。 */
    let best = cands[0];
    cands.forEach(c=>{
      if(c === best) return;
      const better = dot.shape === 'enddot'
        ? canReachFwd(best.id, c.id, dot.id)    // best から c へ行ける＝ c の方が後ろ
        : canReachFwd(c.id, best.id, dot.id);   // c から best へ行ける＝ c の方が前
      if(better) best = c;
    });
    return best;
  };
  const nodeOrder = new Map(state.nodes.map((n, i)=> [n.id, i]));   // 元の記述順（順番の手がかり）
  const dotPlace = new Map();   // dotNode -> anchorNode（隣に揃えて置く●）
  if(lanes.length){
    state.nodes.forEach(n=>{ if(isDot(n.shape)){ const a = anchorNodeOf(n); if(a) dotPlace.set(n, a); } });
  }
  // Keep the order of start-dot targets. Their first process nodes share one
  // flow slot so that the dots and their targets form aligned parallel starts.
  const startAnchorOrder = new Map();
  dotPlace.forEach((anchor, dot)=>{
    if(dot.shape !== 'startdot' || startAnchorOrder.has(anchor.id)) return;
    startAnchorOrder.set(anchor.id, state.nodes.indexOf(dot));
  });

  // セル(レーン×フェーズ)ごとにノードを詰める
  const cell = new Map();
  const key = (l,p)=> l + '\u001f' + p;
  const orphans = [];
  state.nodes.forEach(n=>{
    if(dotPlace.has(n)) return;   // 隣に揃えて置く●はグリッドから除外する
    const laneId = n.laneId || (lanes[0] && lanes[0].id);
    const phaseId = state.phases.length ? n.phaseId || phases[0].id : '__all';
    if(!laneId){ orphans.push(n); return; }
    const k = key(laneId, phaseId);
    if(!cell.has(k)) cell.set(k, []);
    cell.get(k).push(n);
  });

  // 図形1つ分の大きさ。流れ方向(main)とレーンを横切る方向(cross)で読み替える
  const nodeMain  = dir === 'LR' ? L.nodeW : L.nodeH;
  const nodeCross = dir === 'LR' ? L.nodeH : L.nodeW;

  // 各ノードから前向きに終了●へ到達できるか（開始→終了の本線を主列に置くのに使う。要求1）
  const reachesEnd = new Map();
  {
    const fwd = new Map();
    state.nodes.forEach(n=> fwd.set(n.id, []));
    state.links.forEach(e=>{ if(fwd.has(e.from)) fwd.get(e.from).push(e.to); });
    const endIds = new Set(state.nodes.filter(n=> n.shape === 'enddot').map(n=> n.id));
    const canReach = (id, seen)=>{
      if(reachesEnd.has(id)) return reachesEnd.get(id);
      if(seen.has(id)) return false;
      seen.add(id);
      let r = endIds.has(id);
      if(!r){ for(const v of (fwd.get(id) || [])){ if(canReach(v, seen)){ r = true; break; } } }
      seen.delete(id);
      if(!seen.size) reachesEnd.set(id, r);   // 確定値のみ記録（再帰途中の暫定値は残さない）
      return r;
    };
    state.nodes.forEach(n=> canReach(n.id, new Set()));
  }

  // セル内のノードを「フロー深さ(rank)」で並べる。
  //   ・rank = そのセル内で前につながる距離の最大（前がなければ0）
  //   ・独立したノード（同じセル内でつながっていない）は流れ方向に積む
  //     （＝レーンに足したノードは上下(TB)/左右(LR)にマージンを空けて並ぶ。要求3）
  //   ・同じ親を持つ枝だけ交差方向に横並び（LRは縦・TBは横。分岐が線を跨がない。仕様5/ルール3）
  //   ・つながっている場合は必ず TO が FROM より後ろ(下/右)の流れ位置になる（要求2）
  function computeCellLayout(list){
    const ids = new Set(list.map(n=>n.id));
    // 循環（例: n18→n19→n20→n18）は戻りの1本だけを無視する。全部無視すると
    // 順番の手がかりが消えて、入口(n18)が出口(n20)より後ろに並んでしまう。
    const back = findBackEdges(
      ids, state.links,
      (id)=> nodeOrder.has(id) ? nodeOrder.get(id) : 0,
      (id)=> state.links.some(e=> e.to === id && e.from !== id && !ids.has(e.from)),
    );
    const predOf = (id)=> state.links
      .filter(e=>e.to === id && ids.has(e.from) && e.from !== id && !back.has(e.from + '' + id))
      .map(e=>e.from);
    const rank = new Map();
    const rankOf = (id, seen)=>{
      if(rank.has(id)) return rank.get(id);
      if(seen.has(id)) return 0;      // 循環しても止まるように
      seen.add(id);
      let r = 0;
      predOf(id).forEach(p=>{ r = Math.max(r, rankOf(p, seen) + 1); });
      seen.delete(id);
      rank.set(id, r);
      return r;
    };
    list.forEach(n=> rankOf(n.id, new Set()));
    // rank ごとにまとめ、元の並び順を保つ
    const byRank = new Map();
    list.forEach(n=>{ const r = rank.get(n.id); if(!byRank.has(r)) byRank.set(r, []); byRank.get(r).push(n); });
    const ranks = [...byRank.keys()].sort((a,b)=>a-b);
    // 各 rank を「流れスロット」に割り振る。
    //   ・親を持たない（独立/起点）ノードはそれぞれ単独スロット＝流れ方向に積む
    //   ・同じ親集合の枝はひとつのスロットにまとめ、交差方向に横並びにする
    const pos = new Map();
    let flow = 0, crossCount = 0;
    ranks.forEach(r=>{
      const slots = [];              // 各要素が1つの流れスロット（中身は交差方向に並ぶ）
      const byParent = new Map();    // 親集合キー -> 交差方向に並べる枝
      byRank.get(r).forEach(n=>{
        const ps = predOf(n.id);
        if(startAnchorOrder.has(n.id)){
          const pk = '__start_anchors__';
          if(!byParent.has(pk)){ const arr = []; byParent.set(pk, arr); slots.push(arr); }
          byParent.get(pk).push(n);
        }else if(ps.length === 0){
          slots.push([n]);           // independent roots use separate flow slots
        }else{
          const pk = ps.slice().sort().join(',');
          if(!byParent.has(pk)){ const arr = []; byParent.set(pk, arr); slots.push(arr); }
          byParent.get(pk).push(n);
        }

      });
      slots.forEach(sg=>{
        // 分岐の枝は、終了●へ到達できる本線を cross0 に置く。
        // こうすると開始の真下(TB)/右(LR)に終了が並ぶ（要求1）。到達可否が同じなら元の順を保つ。
        if(sg.some(n=> startAnchorOrder.has(n.id))){
          sg.sort((p, q)=> (startAnchorOrder.get(p.id) ?? Infinity) - (startAnchorOrder.get(q.id) ?? Infinity));
        }else if(sg.length > 1){
          sg.sort((p, q)=> (reachesEnd.get(q.id) ? 1 : 0) - (reachesEnd.get(p.id) ? 1 : 0));
        }
        sg.forEach((n, cross)=> pos.set(n.id, { flow, cross }));
        crossCount = Math.max(crossCount, sg.length);
        flow++;
      });
    });
    return { pos, flowCount: flow, crossCount };
  }

  // --- 連結成分（フロー）を求める。開始●〜終了◉ の一続きを1グループとして扱う ---
  const compId = new Map();
  {
    const adj = new Map();
    state.nodes.forEach(n=> adj.set(n.id, []));
    state.links.forEach(e=>{ if(adj.has(e.from) && adj.has(e.to)){ adj.get(e.from).push(e.to); adj.get(e.to).push(e.from); } });
    let c = 0;
    state.nodes.forEach(n=>{
      if(compId.has(n.id)) return;
      const st = [n.id]; compId.set(n.id, c);
      while(st.length){ const u = st.pop(); adj.get(u).forEach(v=>{ if(!compId.has(v)){ compId.set(v, c); st.push(v); } }); }
      c++;
    });
  }
  const compSize = new Map();
  state.nodes.forEach(n=>{ const c = compId.get(n.id); compSize.set(c, (compSize.get(c) || 0) + 1); });
  // 2ノード以上つながっていれば「フロー」。単独ノードは 'misc' に集めて流れ方向に積む（要求3）
  const MISC = 'misc';
  const bucketKeyOf = (n)=> (compSize.get(compId.get(n.id)) >= 2) ? ('g' + compId.get(n.id)) : MISC;

  // レーンごとに、フロー(連結成分)を交差方向へ並列に割り当てる（開始〜終了を1グループに）。
  //   ・各フロー=1トラック。レーン内の全フェーズで同じ交差位置を使うので、TBは横並び・LRは縦並びになる。
  //   ・トラックの中はこれまで通り rank(流れ) と 枝(交差) で並べる。
  const nodePos = new Map();          // node.id -> { flow, cross }
  const cellFlowCount = new Map();    // key(l,p) -> そのセルの流れ方向スロット数
  const laneCross = new Map();        // laneId -> 交差方向の列数
  lanes.forEach(l=>{
    // このレーンに現れるバケツ（フロー/misc）を初出順に並べる
    const order = []; const seen = new Set();
    phases.forEach(p=> (cell.get(key(l.id, p.id)) || []).forEach(n=>{
      const bk = bucketKeyOf(n);
      if(!seen.has(bk)){ seen.add(bk); order.push(bk); }
    }));
    // 各バケツのセルごとの局所レイアウトと、レーン内での交差幅・占有フェーズを求める
    const local = new Map();    // bk -> Map(phaseId -> cl)
    const widthOf = new Map();  // bk -> 交差列数（レーン内最大）
    const phasesOf = new Map(); // bk -> このバケツがノードを持つフェーズid配列
    order.forEach(bk=>{
      const byPhase = new Map(); let w = 1; const ph = [];
      phases.forEach(p=>{
        const sub = (cell.get(key(l.id, p.id)) || []).filter(n=> bucketKeyOf(n) === bk);
        const cl = computeCellLayout(sub);
        byPhase.set(p.id, cl);
        if(sub.length) ph.push(p.id);
        w = Math.max(w, cl.crossCount);
      });
      local.set(bk, byPhase); widthOf.set(bk, w); phasesOf.set(bk, ph);
    });
    // 交差列の割り当て。フェーズが重ならないバケツ同士は同じ列を共有してよい（要求: 別フェーズなら同位置OK）。
    // フェーズ占有が重なるバケツだけ別の列に置く（区間ごとの詰め込み＝first-fit）。
    const occ = new Map();   // phaseId -> Set(占有中の列index)
    phases.forEach(p=> occ.set(p.id, new Set()));
    const baseOf = new Map();
    let laneCols = 0;
    order.forEach(bk=>{
      const w = widthOf.get(bk), ph = phasesOf.get(bk);
      let base = 0;
      for(;;){
        let ok = true;
        for(const pid of ph){ const s = occ.get(pid);
          for(let c = base; c < base + w; c++){ if(s.has(c)){ ok = false; break; } }
          if(!ok) break;
        }
        if(ok) break;
        base++;
      }
      ph.forEach(pid=>{ const s = occ.get(pid); for(let c = base; c < base + w; c++) s.add(c); });
      baseOf.set(bk, base);
      laneCols = Math.max(laneCols, base + w);
    });
    laneCross.set(l.id, Math.max(1, laneCols));
    // 各ノードの最終 (flow, cross) と、セルの流れ方向スロット数を確定
    phases.forEach(p=>{
      let flowMax = 0;
      order.forEach(bk=>{
        const cl = local.get(bk).get(p.id);
        flowMax = Math.max(flowMax, cl.flowCount);
        cl.pos.forEach((pc, id)=> nodePos.set(id, { flow: pc.flow, cross: baseOf.get(bk) + pc.cross }));
      });
      cellFlowCount.set(key(l.id, p.id), flowMax);
    });
  });

  // 同一フェーズで別のレーンへ渡るエッジは、左右どちら向きでも TO を FROM の1つ後ろの
  // 流れ位置へ下げる。こうすると FROM の下(TB)/右(LR)から出て TO の上(TB)/左(LR)へ入る、
  // 自然な下向き（右向き）フローに揃い、横や上に戻る線を避けられる。
  // 下げたノードに続く同じセル内の後続も一緒に下げる。そうしないと
  // 「下げたノード」だけが後ろへ動いて、後続が前に取り残され、並び順が逆転してしまう。
  {
    const phaseOf = (n)=> state.phases.length ? (n.phaseId || phases[0].id) : '__all';
    const laneOf  = (n)=> n.laneId || (lanes[0] && lanes[0].id);
    const nodeById = new Map(state.nodes.map(n=> [n.id, n]));
    const isPlain = (n)=> !!n && !isDot(n.shape);
    // 循環している経路は「戻りの1本」だけ押し下げの対象外にする。
    // 循環に関わる線を全部よけると順序が決まらず、入口のノード(n18)が
    // 出口のノード(n20)より後ろに置かれたままになる。戻りの1本だけ外せば
    // 残りは前→後ろに押し下げられ、押し合って下がり続けることもない。
    const plainIds = new Set(state.nodes.filter(isPlain).map(n=> n.id));
    const samePhaseLinks = state.links.filter(e=>{
      const A = nodeById.get(e.from), B = nodeById.get(e.to);
      return isPlain(A) && isPlain(B) && phaseOf(A) === phaseOf(B);
    });
    const backLinks = findBackEdges(
      plainIds, samePhaseLinks,
      (id)=> nodeOrder.has(id) ? nodeOrder.get(id) : 0,
      // 別フェーズや●から入ってくるノードは、そのかたまりの入口とみなす
      (id)=> state.links.some(e=>{
        const A = nodeById.get(e.from);
        return e.to === id && e.from !== id && (!isPlain(A) || phaseOf(A) !== phaseOf(nodeById.get(id)));
      }),
    );
    // 同一フェーズのリンクだけをたどれる隣接表。後続ノードの判定に使う。
    // 戻りの1本は入れない。入れるとループの先（例: n2→n3→n4→n2 の n3）が
    // 「n2の後続」と見なされず、n2が n3 を飛び越えた位置まで押し下げられて、
    // 間に何も無い空きスロットができてしまう。
    const fwd = new Map();
    state.nodes.forEach(n=> fwd.set(n.id, []));
    state.links.forEach(e=>{
      const A = nodeById.get(e.from), B = nodeById.get(e.to);
      if(!isPlain(A) || !isPlain(B) || phaseOf(A) !== phaseOf(B)) return;
      if(backLinks.has(e.from + '' + e.to)) return;
      fwd.get(e.from).push(e.to);
    });
    const reachMemo = new Map();
    const reaches = (from, target)=>{
      const mk = from + '' + target;
      if(reachMemo.has(mk)) return reachMemo.get(mk);
      const seen = new Set(); const st = (fwd.get(from) || []).slice();
      let found = false;
      while(st.length){
        const u = st.pop();
        if(u === target){ found = true; break; }
        if(seen.has(u)) continue;
        seen.add(u);
        (fwd.get(u) || []).forEach(v=> st.push(v));
      }
      reachMemo.set(mk, found);
      return found;
    };
    // 動かすノードの後続（あとで一緒に押し下げられる）は、空きを探すときの障害物として数えない。
    // 数えてしまうと自分の後続を飛び越えた位置まで下がってしまい、
    // 間に何も無いのに大きな空白ができる。
    const isDescendant = (movedId, otherId)=> reaches(movedId, otherId) && !reaches(otherId, movedId);
    const occupied = (ck, flow, cross, movedId)=>
      (cell.get(ck) || []).some(n=>{
        if(n.id === movedId || isDescendant(movedId, n.id)) return false;
        const p = nodePos.get(n.id);
        return p && p.flow === flow && p.cross === cross;
      });
    const cyclic = new Set();
    state.links.forEach((e, li)=>{
      if(backLinks.has(e.from + '' + e.to)) cyclic.add(li);
    });
    // 追従させる後続を決めるための元の並び順。
    // 同じセル内は「もともと後ろにいた後続」だけを追従対象にする。
    const origFlow = new Map();
    state.nodes.forEach(n=>{ const p = nodePos.get(n.id); if(p) origFlow.set(n.id, p.flow); });
    let changed = true, guard = 0;
    while(changed && guard++ < 30){
      changed = false;
      state.links.forEach((e, li)=>{
        const A = nodeById.get(e.from), B = nodeById.get(e.to);
        if(!isPlain(A) || !isPlain(B)) return;
        if(phaseOf(A) !== phaseOf(B)) return;                              // 同一フェーズのみ
        if(cyclic.has(li)) return;                                         // 循環しているエッジは動かさない
        // 同じセル内の後続: もともと後ろにいたものだけ、前に来ないよう追従させる
        if(laneOf(A) === laneOf(B) && !(origFlow.get(B.id) > origFlow.get(A.id))) return;
        const pa = nodePos.get(A.id), pb = nodePos.get(B.id);
        if(!pa || !pb || pb.flow > pa.flow) return;
        let f = pa.flow + 1;
        while(occupied(key(laneOf(B), phaseOf(B)), f, pb.cross, B.id)) f++;
        nodePos.set(B.id, { flow: f, cross: pb.cross });
        changed = true;
      });
    }
    // 念のための後始末: 同じセルで同じ位置に居残ったものがあれば、順番を保ったまま後ろへずらす。
    // 押し下げが繰り返し上限で打ち切られても、ノードどうしが重ならないようにする。
    lanes.forEach(l=> phases.forEach(p=>{
      const ck = key(l.id, p.id);
      const list = (cell.get(ck) || []).slice().sort((x, y)=>{
        const px = nodePos.get(x.id), py = nodePos.get(y.id);
        return ((px && px.flow) || 0) - ((py && py.flow) || 0);
      });
      const used = new Set();
      list.forEach(n=>{
        const pos = nodePos.get(n.id);
        if(!pos) return;
        let f = pos.flow;
        while(used.has(f + '' + pos.cross)) f++;
        used.add(f + '' + pos.cross);
        if(f !== pos.flow) nodePos.set(n.id, { flow: f, cross: pos.cross });
      });
    }));
    // 押し下げの結果、どのレーンも使っていない段（flow）が空いたまま残ることがある。
    // 例: n1→n2 で n2 を1つ下げたとき、その段を塞いでいた n3 が後からさらに下がると、
    // 間の段が誰にも使われないまま残る。段はフェーズ内でレーンをまたいで揃えているので、
    // 「どのレーンも使っていない段」だけを詰めれば、レーン間の対応は保ったまま
    // 無駄な空白を消せる（「見積を出す→注文を受ける」が他の2.7倍空いていた原因）。
    phases.forEach(p=>{
      const used = new Set();
      lanes.forEach(l=> (cell.get(key(l.id, p.id)) || []).forEach(n=>{
        const pp = nodePos.get(n.id);
        if(pp) used.add(pp.flow);
      }));
      if(!used.size) return;
      const remap = new Map([...used].sort((a, b)=> a - b).map((f, i)=> [f, i]));
      lanes.forEach(l=> (cell.get(key(l.id, p.id)) || []).forEach(n=>{
        const pp = nodePos.get(n.id);
        if(pp) nodePos.set(n.id, { flow: remap.get(pp.flow), cross: pp.cross });
      }));
    });
    // 下げた分、各セルの流れ数を数え直す
    lanes.forEach(l=> phases.forEach(p=>{
      let mx = 0;
      (cell.get(key(l.id, p.id)) || []).forEach(n=>{ const pp = nodePos.get(n.id); if(pp) mx = Math.max(mx, pp.flow + 1); });
      cellFlowCount.set(key(l.id, p.id), mx);
    }));
  }

  const phaseIdxOf = (n)=> state.phases.length ? phases.findIndex(p=> p.id === (n.phaseId || phases[0].id)) : 0;
  const laneIdOf = (n)=> n.laneId || (lanes[0] && lanes[0].id);

  /* 出力の無い終了●は、揃える相手を全部の位置が決まってから選び直す。
     anchorNodeOf は線をたどれるかどうかしか見ないので、並列の枝では先に書かれた方、
     差し戻しの輪の中では線を書いた順で相手が変わり、●が途中の段に置かれていた。
       流れ方向 … 全部の接続元より後ろ（partners を下の dotRel で使う）
       交差方向 … ●と同じレーンの接続元。無ければいちばん後ろの接続元 */
  const endPartners = new Map();   // dotNode -> { partners, j: いちばん後ろの接続元のフェーズ }
  dotPlace.forEach((_, d)=>{
    if(d.shape !== 'enddot' || outAdj.has(d.id)) return;
    const from = new Set(state.links.filter(e=> e.to === d.id).map(e=> e.from));
    const partners = state.nodes.filter(n=> from.has(n.id) && !isDot(n.shape) && nodePos.has(n.id));
    if(!partners.length) return;
    partners.sort((a, b)=> (phaseIdxOf(b) - phaseIdxOf(a)) || (nodePos.get(b.id).flow - nodePos.get(a.id).flow));
    dotPlace.set(d, partners.find(n=> laneIdOf(n) === laneIdOf(d)) || partners[0]);
    endPartners.set(d, { partners, j: phaseIdxOf(partners[0]) });
  });

  // フェーズの幅 = そのフェーズでいちばん多く流れ方向に並ぶ数（レーンをまたいで揃える）
  const phaseRuns = phases.map(p=>{
    let max = 1;
    lanes.forEach(l=> max = Math.max(max, cellFlowCount.get(key(l.id, p.id)) || 0));
    return max;
  });
  // レーンの厚み = そのレーンの交差方向の列数（並列フローの分だけ広がる）
  const laneRuns = lanes.map(l=> Math.max(1, laneCross.get(l.id) || 0));

  const headerMain = dir === 'LR' ? L.laneHeaderW : L.phaseHeaderH;
  let mainStart = headerMain + L.phasePad;   // 帯の内側の余白を空ける。先頭の段の前に●が来る分は、下で足す
  const crossStart = dir === 'LR'
    ? (hasPhaseHeader ? L.phaseHeaderH : 0)
    : (hasPhaseHeader ? L.laneHeaderW : 0);

  const gapAfter = phases.map(()=> L.gapMain);
  // 隣接フェーズをまたぐラベル付き接続にも、ラベルの前後に矢印の棒が出るよう間隔を広げる（要求1.2）。
  // 必要な間隔はラベルの実際の表示幅から求める。固定値だと長いラベルで背景パネルが線を覆い隠してしまう。
  for(let j = 0; j < phases.length - 1; j++){
    let need = 0;
    state.links.forEach(e=>{
      if(!e.label) return;
      const A = state.nodes.find(n=> n.id === e.from), B = state.nodes.find(n=> n.id === e.to);
      if(!A || !B) return;
      const ap = state.phases.length ? (A.phaseId || phases[0].id) : '__all';
      const bp = state.phases.length ? (B.phaseId || phases[0].id) : '__all';
      const aj = phases.findIndex(p=> p.id === ap), bj = phases.findIndex(p=> p.id === bp);
      if((aj === j && bj === j + 1) || (aj === j + 1 && bj === j)) need = Math.max(need, labelMainExtent(e.label, dir) + fanRoom(e));
    });
    if(need) gapAfter[j] = Math.max(gapAfter[j], need);
  }

  /* 段と段の隙間は、その隙間を実際に何が通るかで決める（フェーズ内で一律にしない）。
     ラベル付きの接続がまたぐ隙間だけを広げ、何も通らない隙間は gapInner のまま詰める。
     一律にしていた頃は、長いラベルが1つあるだけでフェーズ全体が間延びしていた
     （英語版の Intake が 110px、ラベルの無い Billing が 22px で、同じ図の中で揃わなかった）。 */
  const phaseGapAt = phases.map((p, j)=>{
    const gaps = new Array(Math.max(0, phaseRuns[j] - 1)).fill(L.gapInner);
    if(!gaps.length) return gaps;
    state.links.forEach(e=>{
      if(!e.label) return;
      const A = state.nodes.find(n=> n.id === e.from), B = state.nodes.find(n=> n.id === e.to);
      if(!A || !B) return;
      const ap = state.phases.length ? (A.phaseId || phases[0].id) : '__all';
      const bp = state.phases.length ? (B.phaseId || phases[0].id) : '__all';
      if(ap !== p.id || bp !== p.id) return;
      const pa = nodePos.get(A.id), pb = nodePos.get(B.id);
      if(!pa || !pb) return;
      const lo = Math.min(pa.flow, pb.flow), hi = Math.max(pa.flow, pb.flow);
      const need = labelMainExtent(e.label, dir) + fanRoom(e);
      // 同じ段どうし（lo === hi）はレーンの間を横に走るので、段の隙間には関係しない
      for(let r = lo; r < hi && r < gaps.length; r++) gaps[r] = Math.max(gaps[r], need);
    });
    return gaps;
  });
  // フェーズの先頭から各段までの距離。隙間が段ごとに違うので足し上げて持つ
  const phaseOffsets = phases.map((p, j)=>{
    const offs = [0];
    for(let r = 1; r < phaseRuns[j]; r++) offs.push(offs[r - 1] + nodeMain + phaseGapAt[j][r - 1]);
    return offs;
  });

  /* ●を流れ方向のどこに置くかを、フェーズの先頭からの距離で決める。
     ●は phase= で指定されたフェーズの中に置く（省略時は接続先と同じフェーズ）。
     最初や最後の段の外へ出る分は、フェーズの間隔を広げて場所を取る。
     取らないと隣のフェーズに食い込み、帯の境目は両側の中身の真ん中に引くので、
     正しい位置にある隣のノードまで境目をまたいで見えてしまう。 */
  /* ●と相手の間隔。ふだんは DOT_GAP で、間に文字が入るときはその分だけ広げる。
       接続のラベル … 線の上に載せても、ラベルの前後に矢印の棒が見えるように
       ●の名前     … TBでは開始●と次の図形の間に挟まる。LRでは左右へ張り出す */
  const dotGapOf = (d)=>{
    let label = 0;
    const partners = dotPlace.get(d);
    state.links.forEach(e=>{
      if(!e.label) return;
      const other = d.shape === 'startdot' ? (e.from === d.id && e.to) : (e.to === d.id && e.from);
      if(other && partners && other === partners.id) label = Math.max(label, labelMainExtent(e.label, dir));
    });
    if(dir === 'LR') return Math.max(DOT_GAP, label, d.label ? (labelPixelWidth(d.label) - DOT_SIZE) / 2 + 6 : 0);
    return Math.max(DOT_GAP, label + (label && d.shape === 'startdot' && d.label ? LABEL_BOX_H : 0));
  };
  const dotRel = new Map();   // dotNode -> { j, rel, same: 接続先と同じフェーズか }
  {
    const sizeOf = (j)=> phaseOffsets[j][phaseRuns[j] - 1] + nodeMain;
    const endOf = (n)=> phaseOffsets[phaseIdxOf(n)][nodePos.get(n.id).flow] + nodeMain;
    const lead = phases.map(()=> 0), trail = phases.map(()=> 0);   // 最初の段の前 / 最後の段の後ろへ出る長さ
    dotPlace.forEach((anchor, d)=>{
      const pos = nodePos.get(anchor.id);
      if(!pos) return;
      const end = endPartners.get(d);
      const aj = end ? end.j : phaseIdxOf(anchor);
      const own = d.phaseId ? phaseIdxOf(d) : -1;
      const j = own >= 0 ? own : aj;   // 指定が無い・もう無いフェーズを指しているときは接続先に合わせる
      // 同じフェーズで同じ列に並ぶ図形。●はこれらと重ならない所に置く
      const column = state.nodes.filter(n=>{
        const q = nodePos.get(n.id);
        return q && q.cross === pos.cross && phaseIdxOf(n) === j && laneIdOf(n) === laneIdOf(anchor);
      });
      const gap = dotGapOf(d), slot = DOT_SIZE + gap;
      const after = (ns)=> Math.max(...ns.map(endOf)) + gap;
      let rel;
      if(d.shape === 'enddot'){
        const before = end ? column.concat(end.partners.filter(n=> phaseIdxOf(n) === j))
                           : (aj === j ? [anchor] : column);
        rel = before.length ? after(before) : 0;
      }else if(aj === j){
        rel = phaseOffsets[j][pos.flow] - slot;
      }else if(aj > j){                       // 接続先が後ろのフェーズ: なるべく後ろへ寄せる
        rel = column.length ? after(column) : sizeOf(j) - DOT_SIZE;
      }else{
        rel = column.length ? -slot : 0;
      }
      dotRel.set(d, { j, rel, slot, same: aj === j });
      // ●のラベルは真下に添える。TBでは下へ、LRでは左右へ●の枠より広がる
      const side  = dir === 'LR' && d.label ? Math.max(0, (labelPixelWidth(d.label) - DOT_SIZE) / 2) : 0;
      const below = dir === 'TB' && d.label ? LABEL_BOX_H : 0;
      // 先頭のフェーズの前は見出しの帯なので、ラベルの張り出しは帯の余白で受ける
      lead[j]  = Math.max(lead[j], (j ? side : Math.max(0, side - L.phasePad)) - rel);
      trail[j] = Math.max(trail[j], rel + DOT_SIZE + side + below - sizeOf(j));
    });
    mainStart += lead[0];
    for(let j = 0; j < phases.length - 1; j++){
      if(trail[j] || lead[j + 1]) gapAfter[j] = Math.max(gapAfter[j], trail[j] + L.gapMain + lead[j + 1]);
    }
  }

  const phaseBands = [];
  let main = mainStart;
  phases.forEach((p, j)=>{
    let size = phaseOffsets[j][phaseRuns[j] - 1] + nodeMain;
    // LRではフェーズ名が上の細い帯（高さ38px固定）に横書きで入る。縦には広げられないので、
    // 名前が帯より長いときは帯の長さ（流れ方向）を広げる。広げないとはみ出して切れる。
    if(hasPhaseHeader && dir === 'LR') size = Math.max(size, headerTextWidth(p.label, 12) + 16);
    phaseBands.push({ phase:p, index:j, start:main, size });
    main += size + gapAfter[j];
  });
  let mainTotal = main - L.gapMain + L.gapMain / 2;   // 仮の長さ。下で最後の帯の終端に置き換える

  const laneBands = [];
  let cross = crossStart;
  lanes.forEach((l, i)=>{
    const lead = (laneLead && laneLead.get(l.id)) || 0;
    let size = lead + laneRuns[i] * nodeCross + (laneRuns[i] + 1) * L.gapCross
             + Math.max(0, ((lanePad && lanePad.get(l.id)) || 0) - L.gapCross);
    // TBではレーン名が上の細い帯（高さ38px固定）に横書きで入る。フェーズ名と同じ理由で、
    // 名前が帯より長いときはレーンの厚みを広げる。
    if(dir === 'TB') size = Math.max(size, headerTextWidth(l.label, 12.5) + 16);
    laneBands.push({ lane:l, index:i, start:cross, size, lead });
    cross += size;
  });
  const crossTotal = cross;

  // 図形の矩形を決める
  const boxes = [];
  lanes.forEach((l, i)=>{
    const band = laneBands[i];
    phases.forEach((p, j)=>{
      const list = cell.get(key(l.id, p.id)) || [];
      list.forEach((n)=>{
        const { flow: col, cross: row } = nodePos.get(n.id);
        const mainPos  = phaseBands[j].start + (phaseOffsets[j][col] != null ? phaseOffsets[j][col] : col * (nodeMain + L.gapInner));
        const crossPos = band.start + band.lead + L.gapCross + row * (nodeCross + L.gapCross);
        const slot = dir === 'LR'
          ? { x: mainPos, y: crossPos, w: L.nodeW, h: L.nodeH }
          : { x: crossPos, y: mainPos, w: L.nodeW, h: L.nodeH };
        // ●は枠を小さくする。矢印は矩形の縁から引くので、ここを縮めないと線が離れて見える
        const box = isDot(n.shape)
          ? { x: slot.x + (slot.w - DOT_SIZE)/2, y: slot.y + (slot.h - DOT_SIZE)/2, w: DOT_SIZE, h: DOT_SIZE }
          : slot;
        boxes.push({ node:n, index: state.nodes.indexOf(n), ...box });
      });
    });
  });

  // 開始/終了の●を、接続先ノードの手前(左/上)・先(右/下)へ、交差軸を揃えて置く。
  // ・開始●は接続先の左(LR)/上(TB)、終了●は右(LR)/下(TB)  … 仕様1・2
  // ・交差軸(LRならy、TBならx)を接続先に合わせるので、矢印はまっすぐ引ける … 仕様3
  const gridBoxes = boxes.slice();   // ●を足す前の図形だけ（重なり判定に使う）
  const boxByNode = new Map(boxes.map(b=>[b.node, b]));
  const dotBoxes = [];

  // Place multiple start dots from one lane/phase as a single row (TB) or column (LR).
  const startGroups = new Map();
  dotPlace.forEach((anchor, dot)=>{
    if(dot.shape !== 'startdot' || !dotRel.has(dot) || !dotRel.get(dot).same) return;
    const laneId = anchor.laneId || (lanes[0] && lanes[0].id);
    const phaseId = state.phases.length ? (anchor.phaseId || phases[0].id) : '__all';
    const groupKey = laneId + '\u001f' + phaseId;
    if(!startGroups.has(groupKey)) startGroups.set(groupKey, []);
    startGroups.get(groupKey).push({ anchor, dot, laneId });
  });
  const startSlot = new Map();
  startGroups.forEach(group=>{
    if(group.length < 2) return;
    group.sort((p, q)=> state.nodes.indexOf(p.dot) - state.nodes.indexOf(q.dot));
    const anchorBoxes = group.map(g=>boxByNode.get(g.anchor)).filter(Boolean);
    if(!anchorBoxes.length) return;
    const slot = Math.max(...group.map(g=> dotRel.get(g.dot).slot));
    if(dir === 'TB'){
      const y = Math.max(headerMain, Math.min(...anchorBoxes.map(ab=>ab.y - slot)));
      group.forEach(g=>{
        const ab = boxByNode.get(g.anchor);
        startSlot.set(g.dot, { x:ab.x + (ab.w - DOT_SIZE)/2, y });
      });
    }else{
      const x = Math.max(headerMain, Math.min(...anchorBoxes.map(ab=>ab.x - slot)));
      group.forEach(g=>{
        const ab = boxByNode.get(g.anchor);
        startSlot.set(g.dot, { x, y:ab.y + (ab.h - DOT_SIZE)/2 });
      });
    }
  });
  dotPlace.forEach((a, d)=>{
    const ab = boxByNode.get(a);
    if(!ab) return;   // 接続先がグリッドに無い（通常は起きない）
    let x, y;
    const grouped = startSlot.get(d);
    if(grouped){
      ({ x, y } = grouped);
    }else{
      const { j, rel } = dotRel.get(d);
      const at = Math.max(headerMain, phaseBands[j].start + rel);   // 見出しの帯には食い込ませない
      if(dir === 'LR'){ x = at; y = ab.y + (ab.h - DOT_SIZE)/2; }
      else{ x = ab.x + (ab.w - DOT_SIZE)/2; y = at; }
    }
    const db = { node:d, index: state.nodes.indexOf(d), x, y, w:DOT_SIZE, h:DOT_SIZE };
    boxes.push(db); dotBoxes.push(db);
  });

  // ●が図形や他の●と重なるケース（別フェーズのフローが同じ列を共有する等）は、
  // 交差軸方向へずらして重なりを消す。図形はグリッドで重ならないので、動かすのは●だけ。
  // （要求: ノードは重ねない／別フェーズの開始・終了●が重ならないようにする）
  // ●の大きさは、下に添える名前まで含めて見る。●だけで見ると、終了●が2つ並んだときに
  // 名前どうしが重なって片方が読めない。
  const extentOf = (b)=>{
    const nb = dotNameBox(b);
    if(!nb) return { x:b.x, y:b.y, w:b.w, h:b.h };
    const x = Math.min(b.x, nb.x);
    return { x, y:b.y, w:Math.max(b.x + b.w, nb.x + nb.w) - x, h:nb.y + nb.h - b.y };
  };
  const overlap = (a,b)=> Math.min(a.x+a.w,b.x+b.w)-Math.max(a.x,b.x) > 0
                        && Math.min(a.y+a.h,b.y+b.h)-Math.max(a.y,b.y) > 0;
  const cAxis = dir === 'LR' ? 'y' : 'x', cSize = dir === 'LR' ? 'h' : 'w';
  // 帯の外へ出る長さ。{ lead: 手前側, pad: 奥側 }
  const bandOf = (db)=>{
    const lid = laneIdOf(dotPlace.get(db.node) || db.node);
    return laneBands.find(b=> b.lane.id === lid);
  };
  // LRで、すぐ左の相手のほかからも線が入る終了●は、名前の下を線が回り込む。その通り道も帯に入れる
  const underRun = (db)=> dir === 'LR' && db.node.shape === 'enddot' && db.node.label
    && state.links.some(e=> e.to === db.node.id && e.from !== (dotPlace.get(db.node) || {}).id) ? NAME_RUN + 6 : 0;
  const spill = (e, band)=> ({
    lead: Math.max(0, band.start + 4 - e[cAxis]),
    pad:  Math.max(0, e[cAxis] + e[cSize] + 4 - (band.start + band.size)),
  });
  for(let pass = 0; pass < 6; pass++){
    let moved = false;
    dotBoxes.forEach(db=>{
      const others = gridBoxes.concat(dotBoxes.filter(o=> o !== db)).map(extentOf);
      for(let guard = 0; guard < 8; guard++){
        const me = extentOf(db);
        const hit = others.find(o=> overlap(me, o));
        if(!hit) break;
        // 両側へ逃がした位置を比べ、ほかと重ならず、帯からはみ出さない方を採る。同じなら今いる側へ
        const before = hit[cAxis] - me[cSize] - 4 - me[cAxis], after = hit[cAxis] + hit[cSize] + 4 - me[cAxis];
        const band = bandOf(db);
        const cost = (off)=>{
          const t = { ...me, [cAxis]: me[cAxis] + off };
          const sp = band ? spill(t, band) : { lead:0, pad:0 };
          return others.filter(o=> overlap(t, o)).length * 1000 + sp.lead + sp.pad;
        };
        const near = me[cAxis] + me[cSize] / 2 <= hit[cAxis] + hit[cSize] / 2;
        const cb = cost(before), ca = cost(after);
        db[cAxis] += (cb === ca ? near : cb < ca) ? before : after;
        moved = true;
      }
    });
    if(!moved) break;
  }
  // 名前がレーンの帯からはみ出すなら、その分だけレーンを広げて置き直す
  if(!dotsFitted){
    const pads = new Map(lanePad || []), leads = new Map(laneLead || []);
    let grow = false;
    dotBoxes.forEach(db=>{
      const band = bandOf(db);
      if(!band) return;
      const ext = extentOf(db);
      const sp = spill({ ...ext, h: ext.h + underRun(db) }, band);
      if(sp.lead > 0.5){ grow = true; leads.set(band.lane.id, Math.max(leads.get(band.lane.id) || 0, ((laneLead && laneLead.get(band.lane.id)) || 0) + sp.lead)); }
      if(sp.pad > 0.5){ grow = true; pads.set(band.lane.id, Math.max(pads.get(band.lane.id) || 0, Math.max(L.gapCross, (lanePad && lanePad.get(band.lane.id)) || 0) + sp.pad)); }
    });
    if(grow) return computeLayout(state, pads, leads, true);
  }

  // フェーズ帯を、そのフェーズのノード＋●を含む範囲まで広げる（要求2）。
  // ●は dotRel で決めたフェーズに属するとみなし、流れ方向(TBは縦・LRは横)の範囲を測る。
  if(phases.length){
    const lo = phases.map(()=> Infinity), hi = phases.map(()=> -Infinity);
    boxes.forEach(b=>{
      const j = dotRel.has(b.node) ? dotRel.get(b.node).j : phaseIdxOf(b.node);
      if(j < 0) return;
      let s = dir === 'LR' ? b.x : b.y, e = dir === 'LR' ? b.x + b.w : b.y + b.h;
      /* ●のラベルは●の枠の外（真下）に白い箱で添えるので、箱の分まで帯に入れる。
         入れないと最後の●の「完了」が帯の縁の線に触る。寸法は描画側と同じものを使う。 */
      if(isDot(b.node.shape) && b.node.label){
        if(dir === 'LR'){
          const half = labelPixelWidth(b.node.label) / 2, cx = b.x + b.w / 2;
          s = Math.min(s, cx - half); e = Math.max(e, cx + half);
        }else{
          e = Math.max(e, b.y + b.h + LABEL_BOX_H);
        }
      }
      lo[j] = Math.min(lo[j], s); hi[j] = Math.max(hi[j], e);
    });
    // 中身の無いフェーズは、既定の大きさを保ったまま前のフェーズの後ろに置く
    let tail = null;
    phases.forEach((p, j)=>{
      if(lo[j] !== Infinity){ tail = hi[j]; return; }
      const s = tail != null ? tail + L.gapMain : mainStart;
      lo[j] = s;
      hi[j] = s + Math.max(0, phaseBands[j].size - L.phasePad * 2);
      tail = hi[j];
    });
    /* 帯の縁を決める。隣り合う帯はノードどうしの隙間を真ん中で分け合い、地続きに並べる。
       離して並べていた頃は帯の縁が26px空いて2本並び、レーンの上にフェーズの境界線を
       引いてもどちらが境目なのか分からなかった。内側の余白 phasePad は、
       隙間を分け合った分（gapMain の半分）と同じ値にしてあるので、どの帯も同じだけ空く。 */
    let prevEnd = null;
    phases.forEach((p, j)=>{
      const s = j === 0
        ? Math.max(headerMain, lo[0] - L.phasePad)      // 先頭はレーン名の帯にくっつける
        : Math.max((hi[j - 1] + lo[j]) / 2, prevEnd);   // 以降は前の帯の終端から続ける
      let e = j === phases.length - 1 ? hi[j] + L.phasePad : (hi[j] + lo[j + 1]) / 2;
      // LRではフェーズ名が上の細い帯（高さ38px固定）に横書きで入る。ノードの位置ぴったりに
      // 詰めると名前がはみ出して切れるので、名前に要る長さは残す。
      // 帯の間隔は上で名前のぶんを見込んで取ってあるので、ここで広げても隣とぶつからない。
      if(hasPhaseHeader && dir === 'LR') e = Math.max(e, s + headerTextWidth(p.label, 12) + 16);
      phaseBands[j].start = s;
      phaseBands[j].size = Math.max(0, e - s);
      prevEnd = s + phaseBands[j].size;
    });
    /* 図の長さは最後の帯の終端で決める。以前はここに trailPad（終了●の分）と gapMain/2 を
       足していたが、終了●はもう帯の中に入っているので二重に空けていた
       （examples/order.swim で最後のフェーズの下に 77px の空白が出ていた）。 */
    mainTotal = phaseBands[phases.length - 1].start + phaseBands[phases.length - 1].size;
  }

  const width  = dir === 'LR' ? mainTotal : crossTotal;
  const height = dir === 'LR' ? crossTotal : mainTotal;

  return {
    dir, lanes, phases, hasPhaseHeader,
    laneBands, phaseBands, boxes, orphans,
    dotAnchor: dotPlace,   // ●(dotNode) -> 接続先ノード。描画時に●の実際のレーンを判定するのに使う
    width: Math.max(width, 320),
    height: Math.max(height, 160),
    boxById: new Map(boxes.map(b=>[b.node.id, b])),
  };
}
const IO_SLANT = 16;   // 平行四辺形の斜めの辺が、上と下でずれる幅
function shapeElement(b, shape, fill){
  const { x, y, w, h } = b;
  const st = ` fill="${esc(fill)}" stroke="#42506B" stroke-width="1.6"`;
  if(shape === 'startdot' || shape === 'enddot'){
    const cx = x + w/2, cy = y + h/2;
    const outer = `<circle class="sl-shape" cx="${cx}" cy="${cy}" r="${w/2}" fill="#42506B" stroke="#42506B" stroke-width="1.6"></circle>`;
    // 終了は状態遷移図と同じく二重丸で表す
    return shape === 'enddot'
      ? outer + `<circle cx="${cx}" cy="${cy}" r="${w/2 - 4}" fill="#FFFFFF"></circle><circle cx="${cx}" cy="${cy}" r="${w/2 - 7}" fill="#42506B"></circle>`
      : outer;
  }
  if(shape === 'decision'){
    return `<polygon class="sl-shape" points="${x+w/2},${y} ${x+w},${y+h/2} ${x+w/2},${y+h} ${x},${y+h/2}"${st}></polygon>`;
  }
  if(shape === 'io'){
    const s = IO_SLANT;
    return `<polygon class="sl-shape" points="${x+s},${y} ${x+w},${y} ${x+w-s},${y+h} ${x},${y+h}"${st}></polygon>`;
  }
  const r = (shape === 'start' || shape === 'end') ? h/2 : 7;
  return `<rect class="sl-shape" x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" ry="${r}"${st}></rect>`;
}

/* 折れ線で結ぶ。前後関係（流れ方向）に応じて経路を変える。
   jogIdx: 他の線と重なったときに少しずつ経路をずらすための試行回数（0始まり）。
   ctx.allowCrossIn: 横の出力辺（TB=右 / LR=下）から入ってよいか
     （要求5の例外。TO側に出力が1本も無いときだけ true）。 */
function linkPath(a, b, dir, jogIdx, ctx){
  const ac = { x:a.x + a.w/2, y:a.y + a.h/2 };
  const bc = { x:b.x + b.w/2, y:b.y + b.h/2 };
  const jog = (jogIdx || 0) * 8;
  const allowCrossIn = !!(ctx && ctx.allowCrossIn);
  const inner = ctx && ctx.laneInner;   // 同じレーン内で完結する線は、帯の中だけを通す
  // 線はどれも辺の中央から出す。同じ点から2本出てしまった場合だけ、
  // 描画側（spreadRoot）が根元を辺に沿ってずらす。
  if(dir === 'LR'){
    // 別レーンをまたぐ接続（前進・後退どちらも）は、レーンとレーンの間の隙間
    // （ノードが絶対に無い帯）を通って短く行き来する。同じ列（同フェーズ）はこの後で個別に扱う。
    if(ctx && ctx.gapCross != null && Math.abs(a.x - b.x) >= 1){
      // 同じ隙間を通る他の辺と重ならないよう、隙間内での通り道も少しずつずらす。
      const gyJog = jogIdx ? Math.ceil(jogIdx / 2) * 4 * (jogIdx % 2 ? 1 : -1) : 0;
      const gy = ctx.gapCross + gyJog;
      const clearX = b.x - 18 - jog;
      if(b.x > a.x + a.w - 1){
        // 前進: FROMの右辺（最優先）から出て、隙間を経由してTOの左辺へ入れる
        const sx = a.x + a.w, nearX = sx + 14 + jog;
        const d = `M ${sx} ${ac.y} H ${nearX} V ${gy} H ${clearX} V ${bc.y} H ${b.x}`;
        return { d, tip:{ x:b.x, y:bc.y, dirn:'right' }, mid:{ x:clearX, y:(gy + bc.y)/2 } };
      }
      // 後退・横移動: TOの横の出力辺(下)を出力が使っていなければ、外側(下)を回ってそこへ入れる。
      // レーンの隙間を通すと、同じ所から出る前進の線と根元が重なりやすいため（要求5の例外）。
      if(allowCrossIn){
        const back = Math.max(a.y + a.h, b.y + b.h) + 22 + jog;
        // ラベルは長い横棒の真ん中ではなくFROMのすぐ下に置く。真ん中だと、
        // 同じあたりを通る別の線のラベルと見分けがつかなくなるため。
        return { d:`M ${ac.x} ${a.y + a.h} V ${back} H ${bc.x} V ${b.y + b.h}`,
                 tip:{ x:bc.x, y:b.y + b.h, dirn:'up' },
                 mid:{ x:ac.x, y:Math.min(a.y + a.h + 26, back) } };
      }
      // そうでなければ出力は右/下だけから出す（要求5）。TOのレーンが下なら下辺、上なら右辺から出て、
      // TOへは常に左辺から入る（要求2に整合）。
      if(gy > ac.y){
        const sy = a.y + a.h;
        const d = `M ${ac.x} ${sy} V ${gy} H ${clearX} V ${bc.y} H ${b.x}`;
        return { d, tip:{ x:b.x, y:bc.y, dirn:'right' }, mid:{ x:clearX, y:(gy + bc.y)/2 } };
      }
      const sideX = a.x + a.w + 14 + jog;
      const d = `M ${a.x + a.w} ${ac.y} H ${sideX} V ${gy} H ${clearX} V ${bc.y} H ${b.x}`;
      return { d, tip:{ x:b.x, y:bc.y, dirn:'right' }, mid:{ x:clearX, y:(gy + bc.y)/2 } };
    }
    if(b.x > a.x + a.w - 1){                    // 前進（同じレーン）
      const sx = a.x + a.w, ex = b.x;
      const span = ex - sx;
      const mx = span > 24 ? Math.min(Math.max((sx + ex) / 2 + jog, sx + 6), ex - 6) : (sx + ex) / 2;
      return { d:`M ${sx} ${ac.y} H ${mx} V ${bc.y} H ${ex}`, tip:{ x:ex, y:bc.y, dirn:'right' },
               mid:{ x:mx, y:(ac.y + bc.y)/2 } };
    }
    if(Math.abs(a.x - b.x) < 1){                // 同じフェーズ（レーン間）
      if(bc.y > ac.y){                          // 下のレーンへ: TOの上辺へ入る（要求2）
        const sy = a.y + a.h, ey = b.y;
        return { d:`M ${ac.x} ${sy} V ${ey}`, tip:{ x:ac.x, y:ey, dirn:'down' }, mid:{ x:ac.x, y:(sy + ey)/2 } };
      }
      // 上のレーンへ戻る: 出口は右辺（前進の出力辺）。列の右の余白を上がり、TOの上辺へ入れる（要求5）
      const escX = a.x + a.w + 18 + jog;
      const topY = b.y - 22 - jog;
      return { d:`M ${a.x + a.w} ${ac.y} H ${escX} V ${topY} H ${bc.x} V ${b.y}`, tip:{ x:bc.x, y:b.y, dirn:'down' },
               mid:{ x:(escX + bc.x)/2, y:topY } };
    }
    // 後退（差戻しなど、同じレーン）
    if(allowCrossIn){                           // TOの下辺が空いていれば: 下側を回り込みそこへ入れる（要求5の例外）
      const edge = Math.max(a.y + a.h, b.y + b.h);
      const back = clampChannel(edge + 22 + jog, edge, true, inner);
      // ラベルはFROMのすぐ下に置く（長い横棒の真ん中だと、どの線のラベルか分からなくなる）
      return { d:`M ${ac.x} ${a.y + a.h} V ${back} H ${bc.x} V ${b.y + b.h}`,
               tip:{ x:bc.x, y:b.y + b.h, dirn:'up' },
               mid:{ x:ac.x, y:Math.min(a.y + a.h + 26, back) } };
    }
    // それ以外: TOの下は使わず、上へ回り込んでTOの上辺へ入れる
    // nearY/topY も少しずつずらせるようにし、同じ相手へ戻る複数の線が完全に重ならないようにする
    const nearY = clampChannel(a.y + a.h + 14 + jog, a.y + a.h, true, inner);
    const leftX = Math.min(a.x, b.x) - 22 - jog;
    const topY = clampChannel(Math.min(a.y, b.y) - 18 - jog, Math.min(a.y, b.y), false, inner);
    return { d:`M ${ac.x} ${a.y + a.h} V ${nearY} H ${leftX} V ${topY} H ${bc.x} V ${b.y}`,
             tip:{ x:bc.x, y:b.y, dirn:'down' }, mid:{ x:leftX, y:(nearY + topY)/2 } };
  }
  // TB: 流れは上→下、レーンは左右
  // 別レーンをまたぐ接続（前進・後退どちらも）は、レーンとレーンの間の隙間
  // （ノードが絶対に無い帯）を通って短く行き来する。同じ行（同フェーズ）はこの後で個別に扱う。
  if(ctx && ctx.gapCross != null && Math.abs(a.y - b.y) >= 1){
    // 同じ隙間を通る他の辺と重ならないよう、隙間内での通り道も少しずつずらす。
    const gxJog = jogIdx ? Math.ceil(jogIdx / 2) * 4 * (jogIdx % 2 ? 1 : -1) : 0;
    const gx = ctx.gapCross + gxJog;
    const clearY = b.y - 18 - jog;
    if(b.y > a.y + a.h - 1){
      // 前進: FROMの下辺（最優先）から出て、隙間を経由してTOの上辺へ入れる
      const sy = a.y + a.h, nearY = sy + 14 + jog;
      const d = `M ${ac.x} ${sy} V ${nearY} H ${gx} V ${clearY} H ${bc.x} V ${b.y}`;
      return { d, tip:{ x:bc.x, y:b.y, dirn:'down' }, mid:{ x:gx, y:(clearY + b.y)/2 } };
    }
    // 後退・横移動: TOの横の出力辺(右)を出力が使っていなければ、外側(右)を回ってそこへ入れる。
    // レーンの隙間を通すと、同じ所から出る前進の線と根元が重なりやすいため（要求5の例外）。
    if(allowCrossIn){
      const back = Math.max(a.x + a.w, b.x + b.w) + 22 + jog;
      // ラベルは長い縦棒の真ん中ではなくFROMのすぐ右に置く。真ん中だと、
      // 同じあたりを通る別の線のラベルと見分けがつかなくなるため。
      return { d:`M ${a.x + a.w} ${ac.y} H ${back} V ${bc.y} H ${b.x + b.w}`,
               tip:{ x:b.x + b.w, y:bc.y, dirn:'left' },
               mid:{ x:Math.min(a.x + a.w + 26, back), y:ac.y } };
    }
    // そうでなければ出力は右/下だけから出す（要求5）。TOのレーンが右なら右辺、左なら下辺から出て、
    // TOへは常に上辺から入る（要求2に整合）。
    if(gx > ac.x){
      const d = `M ${a.x + a.w} ${ac.y} H ${gx} V ${clearY} H ${bc.x} V ${b.y}`;
      return { d, tip:{ x:bc.x, y:b.y, dirn:'down' }, mid:{ x:gx, y:(ac.y + clearY)/2 } };
    }
    const sideY = a.y + a.h + 14 + jog;
    const d = `M ${ac.x} ${a.y + a.h} V ${sideY} H ${gx} V ${clearY} H ${bc.x} V ${b.y}`;
    return { d, tip:{ x:bc.x, y:b.y, dirn:'down' }, mid:{ x:gx, y:(sideY + clearY)/2 } };
  }
  if(b.y > a.y + a.h - 1){                      // 前進（同じレーン）
    const sy = a.y + a.h, ey = b.y;
    const span = ey - sy;
    const my = span > 24 ? Math.min(Math.max((sy + ey) / 2 + jog, sy + 6), ey - 6) : (sy + ey) / 2;
    return { d:`M ${ac.x} ${sy} V ${my} H ${bc.x} V ${ey}`, tip:{ x:bc.x, y:ey, dirn:'down' },
             mid:{ x:(ac.x + bc.x)/2, y:my } };
  }
  if(Math.abs(a.y - b.y) < 1){
    if(bc.x > ac.x){                            // 右のレーンへ: TOの左辺へ入る（要求2）
      const sx = a.x + a.w, ex = b.x;
      return { d:`M ${sx} ${ac.y} H ${ex}`, tip:{ x:ex, y:ac.y, dirn:'right' }, mid:{ x:(sx + ex)/2, y:ac.y } };
    }
    // 左のレーンへ戻る: 出口は下辺（前進の出力辺）。行の下の余白を左へ回り、TOの左辺へ入れる（要求5）
    const escY = a.y + a.h + 18 + jog;
    const leftX = b.x - 22 - jog;
    return { d:`M ${ac.x} ${a.y + a.h} V ${escY} H ${leftX} V ${bc.y} H ${b.x}`, tip:{ x:b.x, y:bc.y, dirn:'right' },
             mid:{ x:leftX, y:(escY + bc.y)/2 } };
  }
  // 後退（差戻しなど、同じレーン）
  if(allowCrossIn){                             // TOの右辺が空いていれば: 右側を回り込みそこへ入れる（要求5の例外）
    const edge = Math.max(a.x + a.w, b.x + b.w);
    const back = clampChannel(edge + 22 + jog, edge, true, inner);
    // ラベルはFROMのすぐ右に置く（長い縦棒の真ん中だと、どの線のラベルか分からなくなる）
    return { d:`M ${a.x + a.w} ${ac.y} H ${back} V ${bc.y} H ${b.x + b.w}`,
             tip:{ x:b.x + b.w, y:bc.y, dirn:'left' },
             mid:{ x:Math.min(a.x + a.w + 26, back), y:ac.y } };
  }
  // それ以外: TOの右は使わず、左へ回り込んでTOの左辺へ入れる
  // nearX/topY も少しずつずらせるようにし、同じ相手へ戻る複数の線が完全に重ならないようにする
  const nearX = clampChannel(a.x + a.w + 14 + jog, a.x + a.w, true, inner);
  const leftX = clampChannel(Math.min(a.x, b.x) - 22 - jog, Math.min(a.x, b.x), false, inner);
  const topY = Math.min(a.y, b.y) - 18 - jog;
  return { d:`M ${a.x + a.w} ${ac.y} H ${nearX} V ${topY} H ${leftX} V ${bc.y} H ${b.x}`,
           tip:{ x:b.x, y:bc.y, dirn:'right' }, mid:{ x:leftX, y:(topY + bc.y)/2 } };
}

/* 角の丸み。大きくすると曲がりが分かりやすくなるが、短い区間では潰れる。 */
const CORNER_R = 9;
/* 交差の「またぎ」の半幅。線の太さ1.6pxに対して見て分かる大きさにする。 */
const HOP_R = 5;

const fmtN = (v)=> (Math.round(v * 10) / 10);

function segLength(s){ return Math.abs(s[2] - s[0]) + Math.abs(s[3] - s[1]); }

/* 直角の折れ線を、描画用の d に変換する。
     ・角を丸める … 上からと下からの線が同じ向きへ折れていることが見て分かる
     ・交差点をまたぐ … 交差しているのか合流しているのかを見分けられる
                        （合流は、またがずにカーブで寄り添う）
   判定（貫通・重なり・ラベルの当たり）はすべて直角の経路のまま行う。
   ここは最後に見た目を作るだけなので、座標の意味は変えない。 */
function decoratePath(segs, hops){
  if(!segs.length) return '';

  // どの区間にどのまたぎが乗るかを先に決める。角丸の半径がこれに左右されるため。
  // 角丸を先に決めてしまうと、角のすぐ先にある交差をまたげずに落としてしまう
  // （受注フローの (340,358) がこれで素通りしていた）。
  const onSeg = segs.map(sg=>{
    if(Math.abs(sg[1] - sg[3]) > 0.5) return [];            // 横の区間だけがまたぐ
    const lo = Math.min(sg[0], sg[2]), hi = Math.max(sg[0], sg[2]);
    return hops.filter(h=> Math.abs(h.y - sg[1]) < 1.2 && h.x > lo && h.x < hi)
               .sort((u, v)=> u.x - v.x);
  });

  const pts = [];
  segs.forEach((sg, k)=>{
    const len = segLength(sg) || 1;
    const ux = (sg[2] - sg[0]) / len, uy = (sg[3] - sg[1]) / len;
    // 端からいちばん近いまたぎまでの距離。角丸はその手前で止める
    const list = onSeg[k];
    const nearest = (px)=> list.length ? Math.min(...list.map(h=> Math.abs(h.x - px))) : Infinity;
    const roomIn  = Math.max(0, nearest(sg[0]) - HOP_R - 2);
    const roomOut = Math.max(0, nearest(sg[2]) - HOP_R - 2);
    let rIn  = k > 0 ? Math.min(CORNER_R, len / 2, segLength(segs[k - 1]) / 2, roomIn) : 0;
    let rOut = k < segs.length - 1 ? Math.min(CORNER_R, len / 2, segLength(segs[k + 1]) / 2, roomOut) : 0;
    if(rIn < 2) rIn = 0;        // 丸めきれないほど狭ければ直角のままにする
    if(rOut < 2) rOut = 0;
    pts.push({
      sg, ux, uy,
      a: { x: sg[0] + ux * rIn,  y: sg[1] + uy * rIn  },
      b: { x: sg[2] - ux * rOut, y: sg[3] - uy * rOut },
    });
  });

  const out = ['M ' + fmtN(pts[0].a.x) + ' ' + fmtN(pts[0].a.y)];
  pts.forEach((n, k)=>{
    // この区間のまたぎを、進む向きに並べて描く
    onSeg[k].slice()
      .sort((u, v)=> (n.ux > 0 ? u.x - v.x : v.x - u.x))
      .forEach(h=>{
        // 端（角丸の終わり）に近いときは山を小さくする。それでも狭ければ見送る
        const room = Math.min(Math.abs(h.x - n.a.x), Math.abs(h.x - n.b.x)) - 1;
        const r = Math.min(HOP_R, room);
        if(r < 2.5) return;
        const sx = h.x - n.ux * r, ex = h.x + n.ux * r;
        out.push('L ' + fmtN(sx) + ' ' + fmtN(n.sg[1]));
        // 上へ膨らむ小さな山。制御点を高めに取ると半円に近く見える
        out.push('Q ' + fmtN(h.x) + ' ' + fmtN(n.sg[1] - r * 1.4) + ' ' + fmtN(ex) + ' ' + fmtN(n.sg[1]));
      });
    out.push('L ' + fmtN(n.b.x) + ' ' + fmtN(n.b.y));
    const next = pts[k + 1];
    if(next){
      out.push('Q ' + fmtN(n.sg[2]) + ' ' + fmtN(n.sg[3]) + ' ' + fmtN(next.a.x) + ' ' + fmtN(next.a.y));
    }
  });
  return out.join(' ');
}

/* 線どうしの交わりを「交差」と「合流」に分ける。またぐのは交差だけ。
     交差 … 互いの区間の途中で十字に交わる。またいで通り過ぎる
     合流 … どちらかの端（ノードへの出入りや分岐の根元）で接する。素通しにする
   合流にはかつて点を打っていたが、角を丸めてからは、寄り添うカーブで合流と分かる
   ようになったのでやめた（1.2.1）。交差は「またぎ」が、合流は「カーブ」が目印になる。
   なお2本が同じ軌道に完全に重なる形では、点があっても見分けは付かなかった。
   そこは経路側で軌道を分ける話なので、別の課題として残してある。 */
function crossingsAndJunctions(renders){
  const list = renders.filter(Boolean).map(it=> ({ i: it.i, segs: pathSegmentsOf(it.p.d) }));
  const hopsBy = new Map(list.map(it=> [it.i, []]));
  const near = (a, b)=> Math.abs(a - b) < 2.5;
  const isEnd = (sg, x, y)=> (near(sg[0], x) && near(sg[1], y)) || (near(sg[2], x) && near(sg[3], y));
  list.forEach(A=>{
    A.segs.forEach(h=>{
      if(Math.abs(h[1] - h[3]) > 0.5) return;                 // 横の区間だけがまたぐ
      const hx1 = Math.min(h[0], h[2]), hx2 = Math.max(h[0], h[2]);
      list.forEach(B=>{
        if(B.i === A.i) return;
        B.segs.forEach(v=>{
          if(Math.abs(v[0] - v[2]) > 0.5) return;             // 縦の区間とだけ交わる
          const vy1 = Math.min(v[1], v[3]), vy2 = Math.max(v[1], v[3]);
          const x = v[0], y = h[1];
          if(x < hx1 - 0.5 || x > hx2 + 0.5) return;
          if(y < vy1 - 0.5 || y > vy2 + 0.5) return;
          // どちらかの端で接しているなら合流。またがない
          if(isEnd(h, x, y) || isEnd(v, x, y)) return;
          // 端のすぐ際は、またいでも山がつぶれるだけなので見送る。
          // 少し内側であれば、角丸を小さくしてでもまたぐ（decoratePath 側で調整する）。
          if(x - hx1 < 3 || hx2 - x < 3) return;
          if(y - vy1 < 3 || vy2 - y < 3) return;
          const arr = hopsBy.get(A.i);
          if(!arr.some(q=> near(q.x, x) && near(q.y, y))) arr.push({ x, y });
        });
      });
    });
  });
  return { hopsBy };
}

function arrowHead(tip, color, thick){
  const s = thick ? 9 : 7;
  const { x, y, dirn } = tip;
  const pts = {
    right: `${x},${y} ${x-s},${y-s*0.62} ${x-s},${y+s*0.62}`,
    left:  `${x},${y} ${x+s},${y-s*0.62} ${x+s},${y+s*0.62}`,
    down:  `${x},${y} ${x-s*0.62},${y-s} ${x+s*0.62},${y-s}`,
    up:    `${x},${y} ${x-s*0.62},${y+s} ${x+s*0.62},${y+s}`,
  }[dirn];
  return `<polygon class="sl-arrow" points="${pts}" fill="${esc(color || LINK_COLOR)}"></polygon>`;
}

/* ---- エッジ経路の補助（分岐の角出し・ノード回避） ---- */
/* 直交線分(水平/垂直)が矩形を貫くか。端で触れる程度は許容し、明確に貫くものだけ true。 */
function segHitsBox(x1, y1, x2, y2, box){
  const m = 1, bx0 = box.x + m, bx1 = box.x + box.w - m, by0 = box.y + m, by1 = box.y + box.h - m;
  if(x1 === x2){
    if(x1 <= bx0 || x1 >= bx1) return false;
    const lo = Math.min(y1, y2), hi = Math.max(y1, y2);
    return hi > by0 && lo < by1;
  }
  if(y1 === y2){
    if(y1 <= by0 || y1 >= by1) return false;
    const lo = Math.min(x1, x2), hi = Math.max(x1, x2);
    return hi > bx0 && lo < bx1;
  }
  return false;
}
/* "M x y (H x | V y)*" 形式の経路を線分に分け、いずれかのノードを貫くか調べる。 */
function pathHitsBoxes(d, boxes){
  const t = d.split(/\s+/);
  let x = 0, y = 0, px = 0, py = 0;
  for(let i = 0; i < t.length; i++){
    const c = t[i];
    if(c === 'M'){ x = +t[++i]; y = +t[++i]; px = x; py = y; }
    else if(c === 'H'){ px = x; x = +t[++i]; if(boxes.some(b=> segHitsBox(px, y, x, y, b))) return true; }
    else if(c === 'V'){ py = y; y = +t[++i]; if(boxes.some(b=> segHitsBox(x, py, x, y, b))) return true; }
  }
  return false;
}
/* 分岐(ひし形)の指定した出口ポートから線を出す経路（要求4/5）。
   port = { side, at }。side は TB なら 'bottom'|'right'|'left'、LR なら 'right'|'bottom'|'top'。
   at は流れ方向の出力辺（TB=下 / LR=右）に複数ポートを置くときの、辺上の座標。
   jogIdx で他の線との重なりを少しずらす。 */
/* ctx.laneInner があれば、横へ逃がすチャネルをその範囲（レーン帯の内側）に収める。
   レーンの帯どうしは隙間なく隣接しているので、帯の外へ出た線は区切り線にぴったり重なり、
   隣のレーンを通っているように見える。 */
function clampChannel(ch, from, plus, inner){
  if(!inner) return ch;
  return plus
    ? Math.max(from + 6, Math.min(ch, inner.hi))    // ふちから6pxは必ず離す（線がノードに重なって見えるため）
    : Math.min(from - 6, Math.max(ch, inner.lo));
}

function cornerRoute(a, b, dir, port, jogIdx, ctx){
  const jog = (jogIdx || 0) * 6;
  const inner = ctx && ctx.laneInner;
  const acx = a.x + a.w/2, acy = a.y + a.h/2, bcx = b.x + b.w/2, bcy = b.y + b.h/2;
  const side = port && port.side;
  if(dir === 'TB'){
    if(side === 'bottom'){
      const sx = port.at != null ? port.at : acx;
      const sy = a.y + a.h, ey = b.y;
      const span = ey - sy;
      const my = span > 24 ? Math.min(Math.max((sy + ey) / 2 + jog, sy + 6), ey - 6) : (sy + ey) / 2;
      return { d:`M ${sx} ${sy} V ${my} H ${bcx} V ${ey}`, tip:{ x:bcx, y:ey, dirn:'down' }, mid:{ x:(sx+bcx)/2, y:my } };
    }
    // 左右の辺: 横へ出てから相手の上辺へ入れる（TOは上から接続）。
    // 左辺は入力専用だが、戻りの入力が無い分岐に限り出力に使う（要求5の例外）。
    // 相手が明確に横にあれば まっすぐ横→下。真下寄りなら 横のチャネルを下ってから中心へ戻る。
    const right = side === 'right';
    const sx = right ? a.x + a.w : a.x;
    const offset = right ? (bcx - acx) : (acx - bcx);
    if(offset > a.w / 2){
      return { d:`M ${sx} ${acy} H ${bcx} V ${b.y}`, tip:{ x:bcx, y:b.y, dirn:'down' }, mid:{ x:(sx + bcx)/2, y:acy } };
    }
    const chx = clampChannel(right ? sx + 18 + jog : sx - 18 - jog, sx, right, inner);
    return { d:`M ${sx} ${acy} H ${chx} V ${b.y - 12} H ${bcx} V ${b.y}`, tip:{ x:bcx, y:b.y, dirn:'down' }, mid:{ x:chx, y:(acy + b.y)/2 } };
  }
  if(side === 'right'){            // LR の前進はまっすぐ右へ（TOの左辺へ入る）
    const sy = port.at != null ? port.at : acy;
    const sx = a.x + a.w, ex = b.x;
    const span = ex - sx;
    const mx = span > 24 ? Math.min(Math.max((sx + ex) / 2 + jog, sx + 6), ex - 6) : (sx + ex) / 2;
    return { d:`M ${sx} ${sy} H ${mx} V ${bcy} H ${ex}`, tip:{ x:ex, y:bcy, dirn:'right' }, mid:{ x:mx, y:(sy+bcy)/2 } };
  }
  // 上下の辺(LR): 縦へ出てから相手の左辺へ入れる（TOは左から接続）。
  // 上辺は入力専用だが、戻りの入力が無い分岐に限り出力に使う（要求5の例外）。
  const bottom = side === 'bottom';
  const sy = bottom ? a.y + a.h : a.y;
  const offset = bottom ? (bcy - acy) : (acy - bcy);
  if(offset > a.h / 2){
    return { d:`M ${acx} ${sy} V ${bcy} H ${b.x}`, tip:{ x:b.x, y:bcy, dirn:'right' }, mid:{ x:acx, y:(sy + bcy)/2 } };
  }
  const chy = clampChannel(bottom ? sy + 18 + jog : sy - 18 - jog, sy, bottom, inner);
  return { d:`M ${acx} ${sy} V ${chy} H ${b.x - 12} V ${bcy} H ${b.x}`, tip:{ x:b.x, y:bcy, dirn:'right' }, mid:{ x:(acx + b.x)/2, y:chy } };
}
/* ノードを貫く経路を、横のチャネルに逃がして迂回する（要求3）。避けられなければ null。
   ctx.allowCrossIn が偽なら、TOの右(TB)/下(LR)から入る経路は使わない（要求5）。 */
function detourRoute(a, b, dir, boxes, jogIdx, ctx){
  const idx = jogIdx || 0;
  const pad = 20 + idx * 8;
  const allowCrossIn = !!(ctx && ctx.allowCrossIn);
  const inner = ctx && ctx.laneInner;   // 同じレーン内で完結する線は、帯の中だけを通す
  if(dir === 'TB'){
    const acx = a.x + a.w/2, bcx = b.x + b.w/2, bcy = b.y + b.h/2;
    // band: 出口の高さ〜TOの高さの間（前進・後退どちらでも成り立つよう min/max で範囲を取る）
    const sy = a.y + a.h;
    const yLo = Math.min(sy, b.y), yHi = Math.max(sy, b.y);
    const band = boxes.filter(o=> o.y < yHi && o.y + o.h > yLo);
    const rx = clampChannel(Math.max(a.x + a.w, b.x + b.w, ...band.map(o=> o.x + o.w)) + pad,
                            Math.max(a.x + a.w, b.x + b.w), true, inner);
    const lx = clampChannel(Math.min(a.x, b.x, ...band.map(o=> o.x)) - pad,
                            Math.min(a.x, b.x), false, inner);
    const order = allowCrossIn ? [rx, lx] : [lx];
    // 同じ高さから出る他の辺と退避行が重なるのを避けるため、退避の高さも試行ごとにずらす。
    // ただし退避する行がノードの中へ入らないよう、手前のノードの上で止める。
    // ふちから数pxだけ内側を通ると、線がノードに重なって見えてしまうため。
    let escY = sy + 14 + idx * 10;
    {
      const blockers = boxes.filter(o=> o.y + o.h > sy && o.y < escY + 8);
      if(blockers.length){
        const top = Math.min(...blockers.map(o=> o.y));
        if(top - 8 > sy) escY = Math.min(escY, top - 8);
      }
    }
    for(const chx of order){
      const enterR = chx > bcx, ex = enterR ? b.x + b.w : b.x;
      const d = `M ${acx} ${sy} V ${escY} H ${chx} V ${bcy} H ${ex}`;
      if(!pathHitsBoxes(d, boxes)) return { d, tip:{ x:ex, y:bcy, dirn: enterR ? 'left' : 'right' }, mid:{ x:chx, y:(sy + bcy)/2 } };
    }
  }else{
    const acy = a.y + a.h/2, bcx = b.x + b.w/2, bcy = b.y + b.h/2;
    // band: 出口の位置〜TOの位置の間（前進・後退どちらでも成り立つよう min/max で範囲を取る）
    const sx = a.x + a.w;
    const xLo = Math.min(sx, b.x), xHi = Math.max(sx, b.x);
    const band = boxes.filter(o=> o.x < xHi && o.x + o.w > xLo);
    const by = clampChannel(Math.max(a.y + a.h, b.y + b.h, ...band.map(o=> o.y + o.h)) + pad,
                            Math.max(a.y + a.h, b.y + b.h), true, inner);
    const ty = clampChannel(Math.min(a.y, b.y, ...band.map(o=> o.y)) - pad,
                            Math.min(a.y, b.y), false, inner);
    const order = allowCrossIn ? [by, ty] : [ty];
    // 同じ位置から出る他の辺と退避列が重なるのを避けるため、退避の位置も試行ごとにずらす。
    // ただし退避する列がノードの中へ入らないよう、手前のノードの左で止める。
    // ふちから数pxだけ内側を通ると、線がノードに重なって見えてしまうため。
    let escX = sx + 14 + idx * 10;
    {
      const blockers = boxes.filter(o=> o.x + o.w > sx && o.x < escX + 8);
      if(blockers.length){
        const left = Math.min(...blockers.map(o=> o.x));
        if(left - 8 > sx) escX = Math.min(escX, left - 8);
      }
    }
    for(const chy of order){
      const enterB = chy > bcy, ey = enterB ? b.y + b.h : b.y;
      const d = `M ${sx} ${acy} H ${escX} V ${chy} H ${bcx} V ${ey}`;
      if(!pathHitsBoxes(d, boxes)) return { d, tip:{ x:bcx, y:ey, dirn: enterB ? 'up' : 'down' }, mid:{ x:(sx + bcx)/2, y:chy } };
    }
  }
  return null;
}
/* detourRoute でも避けられないときの最後の手段。ノードの列と列の間を1本通り、TOの入力辺
   （TB=上 / LR=左）へ入れる。detourRoute は全部の列の外側しか見ないので、3列に並んだ
   真ん中のノードへ戻る線などは、隣のノードの裏を通っていた。
   流れ方向を m、交差方向を c と読み替えて、TB と LR を同じ式で扱う。 */
function channelRoute(a, b, dir, boxes, jogIdx, ctx){
  const tb = dir === 'TB', GAP = LAYOUT.gapCross / 2, ESC = LAYOUT.gapInner / 2;
  const inner = ctx && ctx.laneInner;
  const flat = (o)=> tb ? { m:o.y, M:o.y + o.h, c:o.x, C:o.x + o.w } : { m:o.x, M:o.x + o.w, c:o.y, C:o.y + o.h };
  const A = flat(a), B = flat(b), all = boxes.concat(a, b), ac = (A.c + A.C) / 2, am = (A.m + A.M) / 2, bc = (B.c + B.C) / 2;
  const chans = [...new Set(all.map(flat).flatMap(o=> [o.c - GAP, o.C + GAP]))]
    .filter(ch=> !inner || (ch >= inner.lo - 0.5 && ch <= inner.hi + 0.5));
  const toMain = tb ? 'V' : 'H', toCross = tb ? 'H' : 'V';
  const at = (c, m)=> tb ? `M ${c} ${m}` : `M ${m} ${c}`;
  const found = [];
  chans.forEach(ch=>{
    const tail = `${toMain} ${B.m - ESC} ${toCross} ${bc} ${toMain} ${B.m}`;
    const len = Math.abs(B.m - A.M) + Math.abs(ch - ac) + Math.abs(ch - bc);
    const add = (d, extra)=>{ if(!pathHitsBoxes(d, all)) found.push({ d, ch, len: len + extra }); };
    add(`${at(ac, A.M)} ${toMain} ${A.M + ESC} ${toCross} ${ch} ${tail}`, 0);   // 流れ方向の出力辺から
    if(ch > A.C) add(`${at(A.C, am)} ${toCross} ${ch} ${tail}`, 1);             // 横の出力辺から
  });
  if(!found.length) return null;
  found.sort((p, q)=> p.len - q.len);
  const { d, ch } = found[Math.min(jogIdx || 0, found.length - 1)];
  const mm = (am + B.m) / 2;
  return { d, tip: tb ? { x:bc, y:B.m, dirn:'down' } : { x:B.m, y:bc, dirn:'right' },
           mid: tb ? { x:ch, y:mm } : { x:mm, y:ch } };
}
/* 同じノードの同じ辺から2本以上の線が出るとき、根元を辺に沿って等間隔に並べ直す（要求5）。
   経路の形は変えず、出発点とそれに続く1区間だけが動く。
   並べる順はその線が曲がっていく側の順なので、「右へ折れる線は右寄りから」出て、
   どの線がどこへ行くのか追いやすくなる。
   1本しか出ていない辺はそのまま。中央から出るべき線が偏らないよう、ここでは動かさない。 */
function spreadRoots(items, boxById){
  const groups = new Map();   // "ノードid + 辺" -> その辺から出る線
  items.forEach(it=>{
    if(!it || !it.p) return;
    const box = boxById.get(it.e.from);
    if(!box) return;
    const t = it.p.d.split(/\s+/);
    if(t[0] !== 'M') return;
    const x = +t[1], y = +t[2];
    const vertical = t[3] === 'V';   // 最初の区間が縦＝上下の辺から出ている
    const edge = vertical
      ? (Math.abs(y - box.y) < 1.5 ? 'top' : 'bottom')
      : (Math.abs(x - box.x) < 1.5 ? 'left' : 'right');
    // 最初に曲がる先。これが「その線が向かう側」で、根元を並べる順になる
    let toward = null;
    for(let i = 3; i < t.length; i += 2){
      if(vertical && t[i] === 'H'){ toward = +t[i + 1]; break; }
      if(!vertical && t[i] === 'V'){ toward = +t[i + 1]; break; }
    }
    const k = it.e.from + '\u001f' + edge;
    if(!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ it, t, box, vertical, toward: toward == null ? (vertical ? x : y) : toward });
  });
  groups.forEach(list=>{
    if(list.length < 2) return;      // 1本だけの辺は中央のまま
    const box = list[0].box, vertical = list[0].vertical;
    const mid = vertical ? box.x + box.w / 2 : box.y + box.h / 2;
    const sideOf = (r)=> Math.abs(r.toward - mid) < 4 ? 0 : Math.sign(r.toward - mid);
    /* 同じ側へ折れて先へ進む線は、行き先が近いものほど外側から出す。
       外側の線が先に折れて先に降りれば、入れ子になって互いに交差しない。 */
    const aheadOf = (r)=>{
      const b = boxById.get(r.it.e.to);
      const d = b ? (vertical ? b.y - box.y - box.h : b.x - box.x - box.w) : -1;
      return d > 0 ? d : null;
    };
    list.sort((p, q)=>{
      const sp = sideOf(p), sq = sideOf(q);
      if(sp !== sq) return sp - sq;
      const dp = aheadOf(p), dq = aheadOf(q);
      if(sp && dp != null && dq != null && dp !== dq) return sp * (dq - dp);
      return p.toward - q.toward;
    });
    const span = vertical ? box.w : box.h;
    const step = Math.round(Math.min(24, Math.max(8, (span - 24) / list.length)) * 2) / 2;
    list.forEach((r, k)=>{
      const off = (k - (list.length - 1) / 2) * step;
      if(!off) return;
      const nt = r.t.slice();
      if(r.vertical) nt[1] = String(+nt[1] + off);
      else nt[2] = String(+nt[2] + off);
      r.it.p = { d: nt.join(' '), tip: r.it.p.tip, mid: r.it.p.mid };
    });
  });
}
/* ●の下から入る線（LRで終了●へ回り込む線）は、●の下に添えた名前の箱の下端で止める。
   箱は線より後に描くので、●まで伸ばすと矢じりが箱の裏に隠れてしまう。
   横に走る区間も、矢じりと棒が見えるだけ箱から離す。 */
function stopBelowName(p, box, extra){
  const nb = p.tip.dirn === 'up' ? dotNameBox(box) : null;
  if(!nb) return p;
  const t = p.d.split(/\s+/), n = t.length;   // … V 横の区間の高さ H x V 矢先
  const tipY = nb.y + nb.h;
  if(t[n - 2] !== 'V' || t[n - 4] !== 'H' || t[n - 6] !== 'V') return p;
  const old = +t[n - 5], run = Math.max(old, tipY + NAME_RUN + extra);
  t[n - 1] = String(tipY);
  t[n - 5] = String(run);
  return { d: t.join(' '), tip: { ...p.tip, y: tipY },
           mid: p.mid && Math.abs(p.mid.y - old) < 0.5 ? { x: p.mid.x, y: run } : p.mid };
}
/* 同じノードの同じ辺から出て、レーンの隙間を通って先へ進む線を、入れ子に並べる。
   形は「出る → 折れる → 隙間を進む → 折れる → 入る」の5区間。外側から出た線（行き先が近い）ほど
   先に折れ、隙間のいちばん奥を通す。並べる場所が無いとき、ノードに当たるときは元のままにする。 */
function nestFan(items, boxById, boxes, bands, dir){
  const m = dir === 'TB' ? 1 : 0, c = 1 - m;   // 流れ方向 / 交差方向の添字
  const lo = (b, ax)=> ax ? b.y : b.x, hi = (b, ax)=> ax ? b.y + b.h : b.x + b.w;
  const groups = new Map();
  items.forEach(it=>{
    if(!it || !it.p) return;
    const a = boxById.get(it.e.from), b = boxById.get(it.e.to);
    const s = pathSegmentsOf(it.p.d);
    if(!a || !b || s.length !== 5 || lo(b, m) <= hi(a, m)) return;
    if(s[0][c] !== s[0][c + 2] || Math.abs(s[0][m] - hi(a, m)) > 1.5) return;   // 流れ方向の辺から出る線だけ
    const side = Math.sign(s[2][c] - (lo(a, c) + hi(a, c)) / 2);
    if(!side || s[2][m + 2] <= s[2][m]) return;
    const k = it.e.from + '\u001f' + side;
    if(!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ it, a, b, s, side });
  });
  groups.forEach(list=>{
    if(list.length < 2) return;
    const { a, side } = list[0];
    list.sort((p, q)=> side * (q.s[0][c] - p.s[0][c]));   // 外側から
    const k = bands.findIndex(b=> lo(a, c) >= b.start && lo(a, c) < b.start + b.size);
    const band = bands[k], next = bands[k + side];
    if(!band || !next) return;
    const edgesIn = (bd)=> boxes.filter(b=> lo(b, c) >= bd.start && lo(b, c) < bd.start + bd.size);
    const border = side > 0 ? band.start + band.size : band.start;
    const inner = edgesIn(band).map(b=> side > 0 ? hi(b, c) : lo(b, c));
    const outer = edgesIn(next).map(b=> side > 0 ? lo(b, c) : hi(b, c));
    const from = side > 0 ? Math.max(...inner) : Math.min(...inner);
    const to = outer.length ? (side > 0 ? Math.min(...outer) : Math.max(...outer)) : next.start + next.size / 2;
    // 隙間の中の通り道を、手前（ノード側）から並べる。レーンの区切り線のそばは避ける
    const lanes = [];
    for(let v = from + side * (TRACK_NODE_GAP + 1); side * (to - v) >= TRACK_NODE_GAP && lanes.length < list.length; v += side * TRACK_SEP){
      if(Math.abs(v - border) < TRACK_LANE_GAP) v = border + side * TRACK_LANE_GAP;
      if(side * (to - v) < TRACK_NODE_GAP) break;
      lanes.push(v);
    }
    if(lanes.length < list.length) return;
    const made = list.map((r, i)=>{
      const turn = hi(a, m) + 10 + i * TRACK_SEP, ch = lanes[list.length - 1 - i];
      const root = r.s[0][c], down = r.s[3][m], end = r.s[4][m + 2], tc = r.s[4][c];
      if(down - turn < 6) return null;
      const d = dir === 'TB' ? `M ${root} ${hi(a, m)} V ${turn} H ${ch} V ${down} H ${tc} V ${end}`
                             : `M ${hi(a, m)} ${root} H ${turn} V ${ch} H ${down} V ${tc} H ${end}`;
      return pathHitsBoxes(d, boxes) ? null : { d, mid: dir === 'TB' ? { x: (ch + tc) / 2, y: down } : { x: down, y: (ch + tc) / 2 } };
    });
    if(made.some(q=> !q)) return;
    list.forEach((r, i)=>{ r.it.p = { ...r.it.p, ...made[i] }; });
  });
}
/* 線の端を、外側の四角ではなく図形の実際の辺に付ける。
   経路は外側の四角（幅×高さ）の縁から引いているので、ひし形の角から外れた根元や、
   平行四辺形の斜めの辺では、線が図形から離れて宙に浮いて見えていた。
   端の区間を図形の側へ伸ばすだけで、経路の曲がり方は変えない。 */
function snapToShapes(items, boxById){
  // (x, y) から図形の内側へ向かって、辺に当たるまでの距離。縦の辺・横の辺のどちらにいるかは vertical で渡す
  const inset = (box, x, y, vertical)=>{
    const dx = Math.abs(x - (box.x + box.w / 2)), dy = Math.abs(y - (box.y + box.h / 2));
    if(box.node.shape === 'decision') return vertical ? box.h * dx / box.w : box.w * dy / box.h;
    if(box.node.shape === 'io' && !vertical){   // 左右の辺だけが斜め。上ほど右へ寄る
      const t = (y - box.y) / box.h;
      return x < box.x + box.w / 2 ? IO_SLANT * (1 - t) : IO_SLANT * t;
    }
    return 0;
  };
  items.forEach(it=>{
    if(!it || !it.p) return;
    const t = it.p.d.split(/\s+/);
    const segs = pathSegmentsOf(it.p.d);
    const from = boxById.get(it.e.from), to = boxById.get(it.e.to);
    if(!segs.length || !from || !to) return;
    const [x1, y1, x2, y2] = segs[0];
    const v1 = t[3] === 'V';
    const i1 = inset(from, x1, y1, v1);
    if(i1 > 0.5){
      if(v1) t[2] = String(y1 + (y1 < from.y + from.h / 2 ? i1 : -i1));
      else   t[1] = String(x1 + (x1 < from.x + from.w / 2 ? i1 : -i1));
    }
    const tip = { ...it.p.tip };
    const v2 = t[t.length - 2] === 'V';
    const i2 = inset(to, tip.x, tip.y, v2);
    if(i2 > 0.5){
      if(v2) tip.y += tip.y < to.y + to.h / 2 ? i2 : -i2;
      else   tip.x += tip.x < to.x + to.w / 2 ? i2 : -i2;
      t[t.length - 1] = String(v2 ? tip.y : tip.x);
    }
    it.p = { d: t.join(' '), tip, mid: it.p.mid };
  });
}
/* 行き先の違う線どうしが同じ軌道に乗っていたら、途中の区間を横へずらして離す。
   行き先が同じ線は、束になって入っていくのが自然なので対象にしない。
   起点が同じでも行き先が違えば離す。束ねると、途中のどこで分かれるのかが読めない。
   根元と矢先の位置は動かさない。戻り値は、離しきれずに残った重なり
   （レーンを広げれば離せるかどうかの判断に使う）。 */
const TRACK_SEP = 8;        // 離したあとの線の間隔
const TRACK_NODE_GAP = 6;   // ノードのふちから空ける距離
const TRACK_LANE_GAP = 5;   // レーンの区切り線から空ける距離
function separateTracks(items, boxes, bands, dir){
  const list = items.filter(it=> it && it.p).map(it=> ({ it, segs: pathSegmentsOf(it.p.d) }));
  const isV = (s)=> s[0] === s[2];
  const isFoe = (A, B)=> A !== B && A.it.e.to !== B.it.e.to;
  list.forEach(A=>{
    A.foes = list.filter(B=> isFoe(A, B));
    A.kin = list.filter(B=> B !== A && !isFoe(A, B));   // 終点が同じ＝束になってよい線
  });

  // 2本が寄り添って走る長さ。ほぼ1本に見える近さ（4px以内）は、間隔が狭いだけのものより重く数える
  // kin なら、ぴったり重なるのは良しとして、数pxだけずれて並ぶのを数える
  const clash = (sa, sb, kin)=>{
    let t = 0;
    for(const s of sa){
      const v = isV(s), ax = v ? 0 : 1, al = 1 - ax;
      for(const q of sb){
        if(isV(q) !== v) continue;
        const apart = Math.abs(s[ax] - q[ax]);
        if(apart >= TRACK_SEP - 0.5 || (kin && apart < 0.5)) continue;
        const n = Math.min(Math.max(s[al], s[al + 2]), Math.max(q[al], q[al + 2]))
                - Math.max(Math.min(s[al], s[al + 2]), Math.min(q[al], q[al + 2]));
        if(n > 4) t += apart <= 4 ? n * 3 : n;
      }
    }
    return t;
  };
  // 交差の数。矢先や根元のすぐそばの交差は、またぎの印が矢印に被って読みにくいので3つ分に数える
  const crossings = (sa, sb)=>{
    let n = 0;
    sa.forEach((s, i)=> sb.forEach((q, k)=>{
      const sv = isV(s);
      if(sv === isV(q)) return;
      const v = sv ? s : q, h = sv ? q : s;
      if(v[0] > Math.min(h[0], h[2]) && v[0] < Math.max(h[0], h[2])
        && h[1] > Math.min(v[1], v[3]) && h[1] < Math.max(v[1], v[3])){
        const atEnd = (j, all)=> (j === 0 || j === all.length - 1) && segLength(all[j]) < 24;
        n += atEnd(i, sa) || atEnd(k, sb) ? 3 : 1;
      }
    }));
    return n;
  };
  // ノードのふちに貼り付いて走る長さ。枠線と1本に見えて、線の行き先が追えない
  const hugging = (segs)=>{
    let t = 0;
    for(let i = 1; i < segs.length - 1; i++){
      const s = segs[i], ax = isV(s) ? 0 : 1, al = 1 - ax;
      const a0 = Math.min(s[al], s[al + 2]), a1 = Math.max(s[al], s[al + 2]);
      for(const b of boxes){
        const c0 = ax ? b.y : b.x, c1 = c0 + (ax ? b.h : b.w), e0 = al ? b.y : b.x, e1 = e0 + (al ? b.h : b.w);
        if(Math.min(Math.abs(s[ax] - c0), Math.abs(s[ax] - c1)) >= 4) continue;
        const n = Math.min(a1, e1) - Math.max(a0, e0);
        if(n > 4) t += n;
      }
    }
    return t;
  };
  // 自分の端ではない●の名前の裏を通る長さ。名前の箱は線より上に描くので、そこで線が途切れて見える
  const nameBoxes = boxes.map(b=> ({ id: b.node.id, box: dotNameBox(b) })).filter(q=> q.box)
    .map(({ id, box })=> ({ id, box: { x: box.x - 4, y: box.y - 4, w: box.w + 8, h: box.h + 8 } }));   // ふちにも触れさせない
  const veiled = (A, segs)=>{
    let t = 0;
    for(const { id, box } of nameBoxes){
      if(id === A.it.e.from || id === A.it.e.to) continue;
      for(const s of segs) if(segHitsBox(s[0], s[1], s[2], s[3], box)) t += isV(s) ? box.h : box.w;
    }
    return t;
  };
  const foeClash = (A, segs)=> A.foes.reduce((t, B)=> t + clash(segs, B.segs), 0);
  // 重なりを減らすのが第一、交差を増やさないのが第二。limit 以上と分かった時点で打ち切る
  const costOf = (A, segs, limit)=>{
    let c = (hugging(segs) + veiled(A, segs)) * 10;
    if(c >= limit) return c;
    for(const B of A.foes){ c += clash(segs, B.segs) * 10; if(c >= limit) return c; }
    for(const B of A.kin){ c += clash(segs, B.segs, true) * 5; if(c >= limit) return c; }
    for(const B of list){ if(B !== A) c += crossings(segs, B.segs) * 4; if(c >= limit) return c; }
    return c;
  };

  // k 番目の区間を、線と直角の向きへ off だけずらす。前後の区間は長さが変わる
  const shift = (segs, k, off)=>{
    const n = segs.map(s=> s.slice());
    const ax = isV(segs[k]) ? 0 : 1;
    n[k][ax] += off; n[k][ax + 2] += off;
    n[k - 1][ax + 2] += off; n[k + 1][ax] += off;
    return n;
  };
  const sameSeg = (a, b)=> a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
  const around = boxes.map(b=> ({ x: b.x - TRACK_NODE_GAP, y: b.y - TRACK_NODE_GAP,
                                  w: b.w + TRACK_NODE_GAP * 2, h: b.h + TRACK_NODE_GAP * 2 }));
  const valid = (old, segs, k)=>{
    const ax = isV(segs[k]) ? 0 : 1, last = segs.length - 1;
    // 根元と矢先の区間は、向きを変えず、根元に5px・矢先に矢印の分（7px）を残す
    for(const j of [k - 1, k + 1]){
      if(j !== 0 && j !== last) continue;
      const before = old[j][ax + 2] - old[j][ax], after = segs[j][ax + 2] - segs[j][ax];
      if(before * after <= 0 || Math.abs(after) < (j === 0 ? 5 : 7)) return false;
    }
    // レーンの区切り線に沿って走らない。図の外へも出ない
    if(ax === (dir === 'TB' ? 0 : 1)){
      const v = segs[k][ax], end = bands[bands.length - 1];
      if(v < bands[0].start || v > end.start + end.size) return false;
      if(bands.some(b=> Math.abs(v - b.start) < TRACK_LANE_GAP || Math.abs(v - b.start - b.size) < TRACK_LANE_GAP)) return false;
    }
    // 動いた区間がノードに近づきすぎない（もともとの区間はそのまま認める）
    for(let i = 1; i < last; i++){
      const s = segs[i];
      if(old[i] && sameSeg(old[i], s)) continue;
      if(around.some(b=> segHitsBox(s[0], s[1], s[2], s[3], b))) return false;
    }
    return true;
  };

  for(let pass = 0; pass < 6; pass++){
    let moved = false;
    list.forEach(A=>{
      // 動かすのは、重なっている線と、束の相手が動いて半端にずれた線だけ
      if(A.segs.length < 3) return;
      if(!foeClash(A, A.segs) && !hugging(A.segs) && !veiled(A, A.segs) && !A.kin.some(B=> B.moved && clash(A.segs, B.segs, true))) return;
      let best = null, bestCost = costOf(A, A.segs, Infinity) - 1;
      const consider = (segs, off)=>{
        const c = costOf(A, segs, bestCost) + Math.abs(off) * 0.2;   // 同点なら動きの小さい方
        if(c < bestCost){ bestCost = c; best = segs; }
      };
      const eachShift = (segs, k, from, to, step, fn)=>{
        for(let o = from; o <= to; o += step) for(const off of [o, -o]){
          const n = shift(segs, k, off);
          if(valid(segs, n, k)) fn(n, off);
        }
      };
      const ks = [];
      for(let k = 1; k < A.segs.length - 1; k++) if(segLength(A.segs[k]) > 1) ks.push(k);
      ks.forEach(k=> eachShift(A.segs, k, 2, 40, 1, consider));
      // 1区間だけでは離せないときに限り、2区間を同時に動かす（粗い刻みで探す）
      if(foeClash(A, best || A.segs) || hugging(best || A.segs) || veiled(A, best || A.segs)){
        ks.forEach((k, i)=> ks.slice(i + 1).forEach(k2=>
          eachShift(A.segs, k, 4, 28, 4, (n, o1)=>
            eachShift(n, k2, 4, 28, 4, (n2, o2)=> consider(n2, Math.abs(o1) + Math.abs(o2))))));
      }
      if(best){ A.segs = best; A.moved = moved = true; }
    });
    if(!moved) break;
  }

  list.forEach(A=>{
    if(!A.moved) return;
    const s = A.segs, old = pathSegmentsOf(A.it.p.d);
    const d = `M ${s[0][0]} ${s[0][1]} ` + s.map(q=> isV(q) ? `V ${q[3]}` : `H ${q[2]}`).join(' ');
    // ラベルの既定の位置も、載っていた区間と一緒に動かす
    let mid = A.it.p.mid;
    if(mid){
      const within = (v, a, b)=> v >= Math.min(a, b) - 1 && v <= Math.max(a, b) + 1;
      const k = old.findIndex(o=> within(mid.x, o[0], o[2]) && within(mid.y, o[1], o[3]));
      if(k >= 0) mid = isV(old[k]) ? { x: mid.x + s[k][0] - old[k][0], y: mid.y }
                                   : { x: mid.x, y: mid.y + s[k][1] - old[k][1] };
    }
    A.it.p = { d, tip: A.it.p.tip, mid };
  });

  const left = [];
  list.forEach(A=> A.segs.forEach(s=> A.foes.forEach(B=>{
    const n = clash([s], B.segs);
    if(n) left.push({ seg: s, len: n });
  })));
  list.forEach(A=> A.segs.forEach((s, i)=>{
    const n = i && i < A.segs.length - 1 ? hugging([s, s, s]) : 0;
    if(n) left.push({ seg: s, len: n });
  }));
  return left;
}
/* 経路(d)を線分の配列に分解する。重なり検出に使う。 */
function pathSegmentsOf(d){
  const t = d.split(/\s+/);
  let x = 0, y = 0;
  const segs = [];
  for(let i = 0; i < t.length; i++){
    const c = t[i];
    if(c === 'M'){ x = +t[++i]; y = +t[++i]; }
    else if(c === 'H'){ const nx = +t[++i]; segs.push([x, y, nx, y]); x = nx; }
    else if(c === 'V'){ const ny = +t[++i]; segs.push([x, y, x, ny]); y = ny; }
  }
  return segs;
}
/* 2つの線分が同じ向きで、ほぼ同じ位置（tol以内）に並んでいる長さ。平行でなければ0。
   ぴったり重なっていなくても数pxしか離れていなければ1本に見えるので、少し幅を持たせて見る。 */
function collinearOverlapLen(s1, s2, tol){
  const t = tol || 0;
  const [a1,b1,a2,b2] = s1, [c1,d1,c2,d2] = s2;
  const v1 = a1 === a2, v2 = c1 === c2;
  if(v1 && v2 && Math.abs(a1 - c1) <= t){
    const lo = Math.max(Math.min(b1,b2), Math.min(d1,d2));
    const hi = Math.min(Math.max(b1,b2), Math.max(d1,d2));
    return Math.max(0, hi - lo);
  }
  if(!v1 && !v2 && Math.abs(b1 - d1) <= t){
    const lo = Math.max(Math.min(a1,a2), Math.min(c1,c2));
    const hi = Math.min(Math.max(a1,a2), Math.max(c1,c2));
    return Math.max(0, hi - lo);
  }
  return 0;
}

/* 図形内のラベルを折り返して <tspan> にする（SVGは自動折り返ししないため） */
function wrapLabel(text, maxChars, maxLines){
  const words = String(text || '').split(/(\s+)/).filter(w=>w.trim() !== '' || w === ' ');
  const lines = [];
  let cur = '';
  const push = ()=>{ if(cur){ lines.push(cur); cur = ''; } };
  const width = (s)=> [...s].reduce((n,ch)=> n + (/[\x00-\xff]/.test(ch) ? 1 : 2), 0);
  for(const w of words){
    if(width(cur + w) > maxChars && cur){ push(); }
    if(width(w) > maxChars){
      for(const ch of w){
        if(width(cur + ch) > maxChars){ push(); }
        cur += ch;
      }
    }else{
      cur += w;
    }
    if(lines.length >= maxLines) break;
  }
  push();
  if(lines.length > maxLines){
    lines.length = maxLines;
    lines[maxLines-1] = lines[maxLines-1].slice(0, Math.max(1, lines[maxLines-1].length - 1)) + '…';
  }
  return lines.length ? lines : [''];
}

/* wrapLabel が「…」で切ったか。切れた文字はホバーで全文を出すために使う。
   （末尾が「…」になるのは、行数が maxLines を超えて切り詰めたときだけ） */
function wrapTruncated(lines){
  const last = lines[lines.length - 1];
  return typeof last === 'string' && last.slice(-1) === '…';
}

function drawSvg(state, lanePad, report, laneLead){
  const lay = computeLayout(state, lanePad, laneLead);
  const shortBy = new Map();   // laneId -> 帯に収めるのに必要だった端の余白
  const pad = 14;
  const titleH = state.title ? 34 : 0;

  // 分岐(ひし形)の出力を別々のポートから出す（要求4/5）。前進する出力が2〜4本のときに割り当てる。
  // ポートは「行き先の交差方向の並び順」と同じ順に並べる。根元の順と行き先の順がねじれると、
  // 分岐を出てすぐの所で線どうしが無駄に交差するため。
  const portMap = new Map();   // link index -> { side, at }
  {
    const bySrc = new Map();
    state.links.forEach((e, i)=>{
      const a = lay.boxById.get(e.from), b = lay.boxById.get(e.to);
      if(!a || !b || a.node.shape !== 'decision') return;
      const fwd = lay.dir === 'TB' ? (b.y > a.y + a.h - 1) : (b.x > a.x + a.w - 1);
      if(!fwd) return;
      if(!bySrc.has(e.from)) bySrc.set(e.from, []);
      bySrc.get(e.from).push({ i, a, b });
    });
    // 戻り（前進でない入力）があるノードは、横の入力辺（TB=左 / LR=上）をその入力のために空けておく。
    const hasBackIn = (id)=> state.links.some(e=>{
      if(e.to !== id || e.from === id) return false;
      const a = lay.boxById.get(e.from), b = lay.boxById.get(id);
      if(!a || !b) return false;
      return lay.dir === 'TB' ? !(b.y > a.y + a.h - 1) : !(b.x > a.x + a.w - 1);
    });
    const FAR   = lay.dir === 'TB' ? 'left'   : 'top';     // 入力辺。例外的に出力へ回すことがある
    const FWD   = lay.dir === 'TB' ? 'bottom' : 'right';   // 流れ方向の出力辺（複数ポートを置ける）
    const CROSS = lay.dir === 'TB' ? 'right'  : 'bottom';  // 横の出力辺
    bySrc.forEach((list, srcId)=>{
      if(list.length < 2 || list.length > 4) return;   // 4本までポート割り当て（5本以上は既定のまま）
      list.sort((p, q)=>{
        const pc = lay.dir === 'TB' ? p.b.x : p.b.y, qc = lay.dir === 'TB' ? q.b.x : q.b.y;
        if(pc !== qc) return pc - qc;
        const pf = lay.dir === 'TB' ? p.b.y : p.b.x, qf = lay.dir === 'TB' ? q.b.y : q.b.x;
        return pf - qf;
      });
      const a = list[0].a;
      const ports = [];
      // 3本以上で、戻りの入力が無いときだけ入力辺も出口に使う（要求5の例外）
      if(list.length >= 3 && !hasBackIn(srcId)) ports.push({ side: FAR });
      const mid = list.length - ports.length - 1;
      for(let k = 0; k < mid; k++){
        const t = (k + 1) / (mid + 1);
        ports.push({ side: FWD, at: lay.dir === 'TB' ? a.x + a.w * t : a.y + a.h * t });
      }
      ports.push({ side: CROSS });
      list.forEach((it, k)=> portMap.set(it.i, ports[k]));
    });
  }

  // FROM/TOの辺ルール（要求5）判定用。辺の役割は向き(LR/TB)によらず固定する。
  // ・出力（線の棒側）は 右 / 下 からだけ出す
  // ・入力（矢印の先側）は 左 / 上 へだけ入れる
  // ・例外: TO側に出力が1本も無いときだけ、横の出力辺（TB=右 / LR=下）からの入力を許す
  //   （終了ノードなど。出力が無ければ、同じ点に線の棒と矢先が重なることはない）
  const laneIdxOf = new Map(lay.lanes.map((l, idx)=> [l.id, idx]));
  // ●(開始/終了)は接続先ノードの隣に実際には描かれるため、経路判定でも自身の宣言レーンではなく
  // 接続先(anchor)のレーンを使う。手書きの.swimや編集操作で●のlaneが接続先とズレていても、
  // 実際の見た目どおりの経路（同レーンならまっすぐ）で線を引けるようにする。
  const resolveLane = (n)=>{
    if(isDot(n.shape)){
      const anchor = lay.dotAnchor.get(n);
      if(anchor) return anchor.laneId || (lay.lanes[0] && lay.lanes[0].id);
    }
    return n.laneId || (lay.lanes[0] && lay.lanes[0].id);
  };
  // 接続の経路をすべて先に確定する（重なりを検出したら少しずつずらす。
  // 要求: 交差は許容するが線の完全な重なりは避ける）。キャンバスサイズを決める前に必要。
  const buildRoutes = (allowCrossInOf)=>{
  const placedSegs = [];
  return state.links.map((e, i)=>{
    const a = lay.boxById.get(e.from), b = lay.boxById.get(e.to);
    if(!a || !b) return null;
    const port = portMap.get(i);
    const laneA = laneIdxOf.get(resolveLane(a.node)), laneB = laneIdxOf.get(resolveLane(b.node));
    const allowCrossIn = allowCrossInOf(e.to);
    // 別レーンをまたぐ接続用: レーン境界のすぐ内側（ノード列と境界線の間の余白）のクロス軸座標。
    // レーン帯どうしは隙間なく隣接している（境界＝線そのもの）ため、境界線上を通ると
    // レーンの区切り線と重なって見える。境界からノード列側へ少し入った余白の中央を使う。
    let gapCross = null;
    if(laneA != null && laneB != null && laneA !== laneB){
      const bandA = lay.laneBands[laneA];
      if(laneB > laneA){
        gapCross = bandA.start + bandA.size - LAYOUT.gapCross / 2;
      }else{
        gapCross = bandA.start + LAYOUT.gapCross / 2;
      }
    }
    // 同じレーンの中だけで完結する接続は、逃がす経路もそのレーンの帯の中に収める。
    // 帯どうしは隙間なく隣接しているため、帯の外へ出た線はレーンの区切り線に重なって、
    // 隣のレーンを通っているように見える（ノード列と境界の間の余白の中央までを許す）。
    let laneInner = null;
    if(laneA != null && laneA === laneB){
      const band = lay.laneBands[laneA];
      laneInner = {
        lo: band.start + LAYOUT.gapCross / 2,
        hi: band.start + band.size - LAYOUT.gapCross / 2,
      };
    }
    const ctx = { allowCrossIn, gapCross, laneInner };
    const obst = lay.boxes.filter(x=> x.node.id !== e.from && x.node.id !== e.to);
    // 各試行を「貫通なし」を最優先、「線の重なりなし」を次点にスコアリングして最良のものを採用する。
    // 単に重なりが無いことだけを基準にすると、貫通しているのにたまたま他の線と重ならない
    // 経路を選んでしまうことがあるため（要求3が要求4より優先）。
    // 自分の両端のノードも、根元と矢先の区間のほかは通らない（裏へ戻ってから反対側に出る線になるため）
    const hits = (d)=> pathHitsBoxes(d, obst) || pathSegmentsOf(d).slice(1, -1)
      .some(s=> segHitsBox(s[0], s[1], s[2], s[3], a) || segHitsBox(s[0], s[1], s[2], s[3], b));
    let best = null, bestScore = -1;
    for(let attempt = 0; attempt < 6 && bestScore < 3; attempt++){
      let p = port ? cornerRoute(a, b, lay.dir, port, attempt, ctx) : linkPath(a, b, lay.dir, attempt, ctx);
      // 要求3: ノードを貫くなら、チャネルへ逃がして迂回する
      if(hits(p.d)){
        let dp = detourRoute(a, b, lay.dir, obst, attempt, ctx);
        if(!dp || hits(dp.d)) dp = channelRoute(a, b, lay.dir, obst, attempt, ctx) || dp;
        if(dp) p = dp;
      }
      p = stopBelowName(p, b, attempt * 8);
      const stillHits = hits(p.d);
      // 重なり判定からは前後1区間ずつ外す。
      // 最初の区間（根元）は、重なっていれば spreadRoot が後で辺に沿ってずらすので数えない。
      // ここで数えると、本当に離したい途中の区間を見つける前に点数が頭打ちになってしまう。
      // 最後の区間（TOへ入る直前）は、複数の矢印が同じ点に収束するのが普通なので数えない。
      const midSegs = pathSegmentsOf(p.d).slice(1, -1);
      const hasOverlap = midSegs.some(s1=> placedSegs.some(s2=> collinearOverlapLen(s1, s2, 10) > 8));
      const score = (stillHits ? 0 : 2) + (hasOverlap ? 0 : 1);
      if(score > bestScore){ bestScore = score; best = p; }
    }
    placedSegs.push(...pathSegmentsOf(best.d).slice(0, -1));
    // ラベルを置いてよいレーン。またぐ接続は、どちらか片方の帯に収まっていればよい
    const lanesOfLink = [laneA, laneB].filter((v, k, arr)=> v != null && arr.indexOf(v) === k);
    return { e, i, p: best, lane: (laneA != null && laneA === laneB) ? laneA : null, lanes: lanesOfLink };
  });
  };
  // 経路は2回引く。1回目で「出力が実際にどの辺から出るか」を調べ、2回目で
  // 出力が1本も使っていない出力辺（TB=右 / LR=下）への入力を許す（要求5の例外）。
  const exitSideOf = (box, d)=>{
    const m = d.match(/^M\s+(-?[\d.]+)\s+(-?[\d.]+)/);
    if(!m || !box) return '';
    const x = +m[1], y = +m[2];
    if(Math.abs(y - (box.y + box.h)) <= 1.5) return 'bottom';
    if(Math.abs(y - box.y) <= 1.5) return 'top';
    if(Math.abs(x - (box.x + box.w)) <= 1.5) return 'right';
    if(Math.abs(x - box.x) <= 1.5) return 'left';
    return '';
  };
  const CROSS_OUT = lay.dir === 'TB' ? 'right' : 'bottom';
  const crossUsed = new Set();
  // 2回目で入り方が変わると、迂回していた線の出口まで変わることがある。出口に使う辺が
  // 増えなくなるまで引き直さないと、同じ点から線が出て、同じ点へ別の線が入ってしまう。
  let linkRenders = buildRoutes(()=> false);
  for(let n = 0; n < 4; n++){
    const before = crossUsed.size;
    linkRenders.forEach(item=>{
      if(!item) return;
      if(exitSideOf(lay.boxById.get(item.e.from), item.p.d) === CROSS_OUT) crossUsed.add(item.e.from);
    });
    if(n && crossUsed.size === before) break;
    linkRenders = buildRoutes((id)=> !crossUsed.has(id));
  }
  // 同じノードの同じ辺から出る線の根元を、辺に沿って等間隔に並べ直す（要求5）
  spreadRoots(linkRenders, lay.boxById);
  // 1つの辺から何本も出る線を、行き先の近い順に入れ子に並べる
  nestFan(linkRenders, lay.boxById, lay.boxes, lay.laneBands, lay.dir);
  // 行き先の違う線が重なっていたら離す
  const leftover = separateTracks(linkRenders, lay.boxes, lay.laneBands, lay.dir);
  snapToShapes(linkRenders, lay.boxById);
  if(report){
    report.clash = leftover.reduce((t, q)=> t + q.len, 0);
    report.clashLanes = new Set();   // 奥側を広げたいレーン
    report.clashLeads = new Set();   // 手前側を広げたいレーン
    leftover.forEach(({ seg })=>{   // レーンを広げて解けるのは、流れ方向に走る区間の重なりだけ
      const vertical = seg[0] === seg[2];
      if(vertical !== (lay.dir === 'TB')) return;
      const v = lay.dir === 'TB' ? seg[0] : seg[1];
      const band = lay.laneBands.find(b=> v >= b.start && v <= b.start + b.size);
      if(!band) return;
      const before = v < band.start + band.lead + LAYOUT.gapCross;   // 最初のノード列より手前
      (before ? report.clashLeads : report.clashLanes).add(band.lane.id);
    });
  }

  /* 接続ラベルの上を他の線が通ると、文字も線も読めなくなる
     （戻りの「再見積」が「審査を依頼」の箱を縦に貫いていた）。
     線のほうを曲げて逃がすと、同じレーン内の戻りの辺が隣のレーンまで遠回りしてしまうので、
     ラベルのほうを**自分の経路に沿って**前後へずらす。経路から離れないので、
     どの線のラベルなのかは見たままで分かる。 */
  {
    const labelBoxOf = (mid, label)=>{
      const tw = labelPixelWidth(label);
      return { x: mid.x - tw/2 - 3, y: mid.y - 12, w: tw + 6, h: 24 };
    };
    // 経路（折れ線）の長さ t（0〜1）の位置を返す
    const pointAt = (segs, t)=>{
      const lens = segs.map(([x1, y1, x2, y2])=> Math.abs(x2 - x1) + Math.abs(y2 - y1));
      const total = lens.reduce((a, b)=> a + b, 0);
      if(!total) return null;
      let want = total * t;
      for(let k = 0; k < segs.length; k++){
        if(want > lens[k]){ want -= lens[k]; continue; }
        const [x1, y1, x2, y2] = segs[k];
        const r = lens[k] ? want / lens[k] : 0;
        return { x: x1 + (x2 - x1) * r, y: y1 + (y2 - y1) * r };
      }
      return null;
    };
    const overlaps = (a, b)=>
      !(a.x + a.w < b.x || b.x + b.w < a.x || a.y + a.h < b.y || b.y + b.h < a.y);
    const segsOf = new Map();
    linkRenders.forEach(item=>{ if(item) segsOf.set(item.i, pathSegmentsOf(item.p.d)); });
    const placedBoxes = [];
    // 箱の中（ふちの外4pxまで）に入る折れ曲がりの数
    const bendsIn = (box, paths)=>{
      let t = 0;
      for(const g of paths) for(let k = 1; k < g.length; k++){
        const s = g[k];
        if(s[0] > box.x - 4 && s[0] < box.x + box.w + 4 && s[1] > box.y - 4 && s[1] < box.y + box.h + 4
          && segLength(s) > 1 && segLength(g[k - 1]) > 1) t++;
      }
      return t;
    };
    // 箱から線までの、いちばん近い距離
    const gapTo = (box, segs)=>{
      let m = Infinity;
      for(const [x1, y1, x2, y2] of segs){
        const dx = Math.max(0, box.x - Math.max(x1, x2), Math.min(x1, x2) - box.x - box.w);
        const dy = Math.max(0, box.y - Math.max(y1, y2), Math.min(y1, y2) - box.y - box.h);
        m = Math.min(m, dx * dx + dy * dy);
      }
      return Math.sqrt(m);
    };
    // ●の名前も避ける。名前の箱は最後に描くので、重なるとラベルの方が隠れて読めなくなる
    const nodeBoxes = lay.boxes.map(b=> ({ x:b.x, y:b.y, w:b.w, h:b.h })).concat(lay.boxes.map(dotNameBox).filter(Boolean));
    linkRenders.forEach(item=>{
      if(!item || !item.e.label) return;
      const others = [];
      linkRenders.forEach(o=>{ if(o && o.i !== item.i) others.push(...(segsOf.get(o.i) || [])); });
      const clear = (mid)=>{
        const box = labelBoxOf(mid, item.e.label);
        if(others.some(([x1, y1, x2, y2])=> segHitsBox(x1, y1, x2, y2, box))) return false;
        // ノードの箱に重なると、図形の文字とラベルが混ざって読めなくなる
        if(nodeBoxes.some(b=> overlaps(box, b))) return false;
        return !placedBoxes.some(b=> overlaps(box, b));
      };
      /* ラベルの箱がレーンの帯からはみ出すと、隣のレーンの持ち物に見える
         （「指定なし」が人レーンから AI レーンへ19pxはみ出していた）。
         同じレーン内で完結する接続は、まず帯に収まる位置だけを探し、
         どうしても空かないときに限って、今までどおり帯の外も許す。 */
      /* レーンの帯からどれだけはみ出すか（0 なら収まっている）。
         またぐ接続は、両端のどちらかの帯に収まっていればよい。 */
      const laneOverflow = (mid)=>{
        const bands = (item.lanes || []).map(k=> lay.laneBands[k]).filter(Boolean);
        if(!bands.length) return 0;
        const box = labelBoxOf(mid, item.e.label);
        const lo = lay.dir === 'TB' ? box.x : box.y;
        const hi = lay.dir === 'TB' ? box.x + box.w : box.y + box.h;
        return Math.min(...bands.map(band=>
          Math.max(0, band.start - lo) + Math.max(0, hi - (band.start + band.size))));
      };
      /* 帯に収まる位置を、経路の区間の中から直接狙う。
         0.38/0.62… の決め打ちだけだと、長いラベルは帯に入る位置を素通りしてしまう。 */
      const laneSpots = ()=>{
        // 帯を横切る向きの、ラベルの箱の半分（TBは幅、LRは高さ）
        const half = lay.dir === 'TB' ? labelPixelWidth(item.e.label) / 2 + 3 : 12;
        const spots = [];
        (item.lanes || []).forEach(k=>{
          const band = lay.laneBands[k];
          if(!band) return;
          const lo = band.start + half, hi = band.start + band.size - half;
          if(lo > hi) return;   // そもそも帯より大きいラベル
          (segsOf.get(item.i) || []).forEach(([x1, y1, x2, y2])=>{
            const along = lay.dir === 'TB' ? [x1, x2] : [y1, y2];
            const fixed = lay.dir === 'TB' ? [y1, y2] : [x1, x2];
            if(Math.abs(fixed[0] - fixed[1]) > 0.5) return;   // 帯を横切る向きには動かせない区間
            const sLo = Math.min(...along), sHi = Math.max(...along);
            const from = Math.max(lo, sLo), to = Math.min(hi, sHi);
            if(from > to) return;
            const c = Math.min(Math.max((sLo + sHi) / 2, from), to);
            spots.push(lay.dir === 'TB' ? { x:c, y:y1 } : { x:x1, y:c });
          });
        });
        return spots;
      };
      // 置き場所の候補を、良い順に数え上げる
      const candidates = function*(){
        const own = segsOf.get(item.i) || [];
        if(item.p.mid) yield item.p.mid;
        // 1) まず経路に沿って前後へずらす。線の上に載ったままなので、見た目がいちばん素直
        for(const t of [0.38, 0.62, 0.3, 0.7, 0.24, 0.76, 0.18, 0.82, 0.12, 0.88]){
          const cand = pointAt(own, t);
          if(cand) yield cand;
        }
        yield* laneSpots();
        // 2) それでも空かないときは、経路から横へ少しだけ外す。
        //    戻りの辺のように、ノードのすぐ脇を通る線はどこへずらしても箱に重なるため
        //    （英語版の「Re-quote」が「Revise the terms」に7px重なっていた）。
        for(const off of [12, -12, 20, -20, 30, -30, 42, -42]){
          for(const seg of own){
            const [x1, y1, x2, y2] = seg;
            const horiz = Math.abs(y1 - y2) < 0.5;
            for(const u of [0.5, 0.35, 0.65, 0.25, 0.75]){
              const px = x1 + (x2 - x1) * u, py = y1 + (y2 - y1) * u;
              yield horiz ? { x:px, y:py + off } : { x:px + off, y:py };
            }
          }
        }
      };
      /* 空いている候補のうち、帯からのはみ出しがいちばん小さいものを採る。
         帯に収まるものが出た時点で打ち切るので、別レーンへ渡る接続（はみ出し常に0）は
         今までどおり「最初に空いていた候補」がそのまま選ばれる。 */
      let mid = null, bestOver = Infinity;
      for(const cand of candidates()){
        if(!clear(cand)) continue;
        const o = laneOverflow(cand);
        if(o < bestOver){ bestOver = o; mid = cand; }
        if(!o) break;
      }
      /* 空きが無いとき、折れ曲がりに載るとき、線から離れたときは、近くをもっと細かく探して
         いちばん害の少ない所に置く。折れ曲がりが隠れると、その線がどこへ向かうのか読めなくなる。
         数字は「何を何より避けるか」の重み。図形と文字 > ほかの線の折れ曲がりと矢じり >
         ほかの線の途中 > ほかの線のものに見える所とレーンの外 > 自分の折れ曲がり > 線からの距離。 */
      {
        const own = segsOf.get(item.i) || [], fits = !!mid && !bestOver;
        const otherPaths = linkRenders.filter(o=> o && o.i !== item.i).map(o=> segsOf.get(o.i) || []);
        const tips = linkRenders.filter(Boolean).map(o=> o.p.tip);
        // 計算の軽い項から足し、いまの最良（limit）を超えた時点で打ち切る
        const harm = (c, limit)=>{
          const box = labelBoxOf(c, item.e.label);
          const gap = gapTo(box, own), over = laneOverflow(c);
          // 帯に収まる場所があったのなら、なるべく帯の外へ出さない（出すとレーンが広がり、図が大きくなる）
          let h = (gap > 0 ? 6 : 0) + 4 * gap + over * 0.5 + (over > 0.01 && fits ? 30 : 0) + 12 * bendsIn(box, [own]);
          if(h >= limit) return h;
          const core = { x: box.x + 2, y: box.y + 2, w: box.w - 4, h: box.h - 4 };
          for(const b of nodeBoxes) if(overlaps(core, b)) h += 200;
          for(const b of placedBoxes) if(overlaps(core, b)) h += 200;
          if(h >= limit) return h;
          for(const t of tips) if(t.x > box.x - 8 && t.x < box.x + box.w + 8 && t.y > box.y - 2 && t.y < box.y + box.h + 2) h += 60;
          for(const [x1, y1, x2, y2] of others) if(segHitsBox(x1, y1, x2, y2, box)) h += 40;
          if(h >= limit) return h;
          if(gap > 0 && gapTo(box, others) < gap + 3) h += 30;
          return h + 60 * bendsIn(box, otherPaths);
        };
        const nearby = function*(){
          yield* candidates();
          for(const [x1, y1, x2, y2] of own){
            const n = Math.ceil((Math.abs(x2 - x1) + Math.abs(y2 - y1)) / 6);
            const side = y1 === y2 ? 13 : labelPixelWidth(item.e.label) / 2 + 4;
            for(let k = 0; k <= n; k++) for(const off of [0, side, -side]){
              const x = x1 + (x2 - x1) * k / n, y = y1 + (y2 - y1) * k / n;
              yield y1 === y2 ? { x, y: y + off } : { x: x + off, y };
            }
          }
        };
        let least = mid ? harm(mid, Infinity) : Infinity;
        if(least >= 6) for(const c of nearby()){
          const h = harm(c, least);
          if(h < least - 0.01){ least = h; mid = c; }
        }
      }
      if(!mid) mid = item.p.mid;
      if(mid){
        item.p.mid = mid;
        placedBoxes.push(labelBoxOf(mid, item.e.label));
        // 帯に収まらなかったら、収めるのに要る端の余白を控えておく（2周目で使う）
        if(laneOverflow(mid) > 0.01 && (item.lanes || []).length){
          const half = lay.dir === 'TB' ? labelPixelWidth(item.e.label) / 2 + 3 : 12;
          const need = half + LAYOUT.gapCross / 2;
          // いちばん収まりに近いレーンを広げる
          const box = labelBoxOf(mid, item.e.label);
          const lo = lay.dir === 'TB' ? box.x : box.y;
          const hi = lay.dir === 'TB' ? box.x + box.w : box.y + box.h;
          let bestK = null, bestO = Infinity;
          item.lanes.forEach(k=>{
            const band = lay.laneBands[k];
            if(!band) return;
            const o = Math.max(0, band.start - lo) + Math.max(0, hi - (band.start + band.size));
            if(o < bestO){ bestO = o; bestK = k; }
          });
          if(bestK != null){
            const id = lay.laneBands[bestK].lane.id;
            shortBy.set(id, Math.max(shortBy.get(id) || 0, need));
          }
        }
      }
    });
  }

  // 経路がノードの並び（lay.width/height）よりはみ出すことがある（隙間を通る経路など）。
  // はみ出した分だけキャンバスを広げ、負の座標が出た場合は原点をずらして描画が切れないようにする。
  let minX = 0, minY = 0, maxX = lay.width, maxY = lay.height;
  linkRenders.forEach(item=>{
    if(!item) return;
    pathSegmentsOf(item.p.d).forEach(([x1, y1, x2, y2])=>{
      minX = Math.min(minX, x1, x2); maxX = Math.max(maxX, x1, x2);
      minY = Math.min(minY, y1, y2); maxY = Math.max(maxY, y1, y2);
    });
    // 接続のラベルも範囲に入れる。入れないとレーンの外に出たラベルが切れて見えなくなる。
    if(item.e.label){
      const tw = labelPixelWidth(item.e.label);
      minX = Math.min(minX, item.p.mid.x - tw/2 - 2); maxX = Math.max(maxX, item.p.mid.x + tw/2 + 2);
      minY = Math.min(minY, item.p.mid.y - 11);       maxY = Math.max(maxY, item.p.mid.y + 11);
    }
  });
  const shiftX = -Math.min(0, minX), shiftY = -Math.min(0, minY);
  const W = (maxX + shiftX) + pad * 2;
  const H = (maxY + shiftY) + pad * 2 + titleH;

  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Inter, 'Yu Gothic UI', 'Meiryo UI', sans-serif">`);
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#FFFFFF"></rect>`);
  if(state.title){
    out.push(`<text x="${W/2}" y="24" text-anchor="middle" font-size="16" font-weight="700" fill="#16233A">${esc(state.title)}</text>`);
  }
  out.push(`<g transform="translate(${pad + shiftX}, ${pad + titleH + shiftY})">`);

  // レーンの帯と見出し
  lay.laneBands.forEach(band=>{
    const l = band.lane;
    const fill = l.color || '#F7F9FB';
    if(lay.dir === 'LR'){
      out.push(`<g data-pick="lane" data-idx="${state.lanes.indexOf(l)}">`);
      out.push(`<rect class="sl-shape" x="0" y="${band.start}" width="${lay.width}" height="${band.size}" fill="${esc(fill)}" fill-opacity="0.55" stroke="#B9C7DA"></rect>`);
      out.push(`<rect x="0" y="${band.start}" width="${LAYOUT.laneHeaderW}" height="${band.size}" fill="${esc(fill)}" stroke="#B9C7DA"></rect>`);
      const laneLines = wrapLabel(l.label, 14, headerLines(band.size));
      if(wrapTruncated(laneLines)) out.push(`<title>${esc(l.label)}</title>`);
      laneLines.forEach((ln, i, all)=>{
        const y = band.start + band.size/2 + (i - (all.length-1)/2) * 15 + 5;
        out.push(`<text x="${LAYOUT.laneHeaderW/2}" y="${y}" text-anchor="middle" font-size="12.5" font-weight="700" fill="#16233A">${esc(ln)}</text>`);
      });
      out.push(`</g>`);
    }else{
      out.push(`<g data-pick="lane" data-idx="${state.lanes.indexOf(l)}">`);
      out.push(`<rect class="sl-shape" x="${band.start}" y="0" width="${band.size}" height="${lay.height}" fill="${esc(fill)}" fill-opacity="0.55" stroke="#B9C7DA"></rect>`);
      out.push(`<rect x="${band.start}" y="0" width="${band.size}" height="${LAYOUT.phaseHeaderH}" fill="${esc(fill)}" stroke="#B9C7DA"></rect>`);
      out.push(`<text x="${band.start + band.size/2}" y="${LAYOUT.phaseHeaderH/2 + 5}" text-anchor="middle" font-size="12.5" font-weight="700" fill="#16233A">${esc(l.label)}</text>`);
      out.push(`</g>`);
    }
  });

  /* フェーズを1つおきに、ごく薄く沈める。
     フェーズ名は端の列にしか出ないので、境目の線1本だけだと、帯が3つ4つと続いたときに
     いま見ているのが何番目なのか目で数えることになる。1つおきに沈めれば数えなくて済む。

     レーンの色そのものを計算して暗くするのではなく、上に黒い膜を敷く。
     色は16進のほかに色名や rgb() でも書けるので（1.5.0）、エンジン側が RGB を
     知らないことがあり、明度を計算できないため。膜なら書き方を問わず同じに効く。
     帯は fill-opacity 0.55 で白地に敷かれていて、どんな色でも明るい側へ寄るので、
     乗算で効く黒の膜はどの色でもほぼ同じだけ沈む（黒いレーンでも ΔE00 1.1）。

     塗る範囲は帯と帯の隙間も含める。境目の線はちょうど次の帯の先頭に引かれるので、
     そこまで塗ると縞の切れ目と線が重なる。レーン名・フェーズ名の列は塗らない。 */
  if(lay.phaseBands.length > 1){
    const headCross = lay.dir === 'LR' ? LAYOUT.phaseHeaderH : LAYOUT.laneHeaderW;
    const endMain = lay.dir === 'LR' ? lay.width : lay.height;
    const endCross = lay.dir === 'LR' ? lay.height : lay.width;
    lay.phaseBands.forEach((pb, j)=>{
      if(j % 2 === 0) return;   // 1つめの帯は今までどおりの色
      const to = lay.phaseBands[j + 1] ? lay.phaseBands[j + 1].start : endMain;
      const r = lay.dir === 'LR'
        ? { x: pb.start, y: headCross, w: to - pb.start, h: endCross - headCross }
        : { x: headCross, y: pb.start, w: endCross - headCross, h: to - pb.start };
      // pointer-events を切る。切らないと、この膜が図形のクリック判定を奪う
      out.push(`<rect class="sl-phase-stripe" x="${fmtN(r.x)}" y="${fmtN(r.y)}" width="${fmtN(r.w)}" height="${fmtN(r.h)}" fill="#000000" fill-opacity="${PHASE_STRIPE}" pointer-events="none"></rect>`);
    });
  }

  /* フェーズの境目を、レーンの上にも薄く引く。
     フェーズ名は端の列にしか出ないので、名前が無い側ではノードがどのフェーズに
     入っているのかを目で辿ることになっていた。帯は地続きなので境目は1本で足りる。 */
  if(lay.hasPhaseHeader && lay.phaseBands.length > 1){
    lay.phaseBands.slice(1).forEach(pb=>{
      out.push(lay.dir === 'LR'
        ? `<line x1="${pb.start}" y1="${LAYOUT.phaseHeaderH}" x2="${pb.start}" y2="${lay.height}" stroke="${PHASE_RULE}" stroke-width="1"></line>`
        : `<line x1="${LAYOUT.laneHeaderW}" y1="${pb.start}" x2="${lay.width}" y2="${pb.start}" stroke="${PHASE_RULE}" stroke-width="1"></line>`);
    });
  }

  // フェーズの見出し
  if(lay.hasPhaseHeader){
    lay.phaseBands.forEach(pb=>{
      const idx = state.phases.indexOf(pb.phase);
      if(lay.dir === 'LR'){
        out.push(`<g data-pick="phase" data-idx="${idx}">`);
        out.push(`<rect class="sl-shape" x="${pb.start}" y="0" width="${pb.size}" height="${LAYOUT.phaseHeaderH}" fill="#EEF4FB" stroke="#B9C7DA"></rect>`);
        out.push(`<text x="${pb.start + pb.size/2}" y="${LAYOUT.phaseHeaderH/2 + 5}" text-anchor="middle" font-size="12" font-weight="700" fill="#3C516C">${esc(pb.phase.label)}</text>`);
        out.push(`</g>`);
      }else{
        out.push(`<g data-pick="phase" data-idx="${idx}">`);
        out.push(`<rect class="sl-shape" x="0" y="${pb.start}" width="${LAYOUT.laneHeaderW}" height="${pb.size}" fill="#EEF4FB" stroke="#B9C7DA"></rect>`);
        // TBのフェーズ名は幅132pxの左の列に入る。横には広げられないので折り返す（レーン名と同じ扱い）
        const phaseLines = wrapLabel(pb.phase.label, 14, headerLines(pb.size));
        if(wrapTruncated(phaseLines)) out.push(`<title>${esc(pb.phase.label)}</title>`);
        phaseLines.forEach((ln, i, all)=>{
          const y = pb.start + pb.size/2 + (i - (all.length-1)/2) * 15 + 5;
          out.push(`<text x="${LAYOUT.laneHeaderW/2}" y="${y}" text-anchor="middle" font-size="12" font-weight="700" fill="#3C516C">${esc(ln)}</text>`);
        });
        out.push(`</g>`);
      }
    });
  }

  const { hopsBy } = crossingsAndJunctions(linkRenders);
  linkRenders.forEach(item=>{
    if(!item) return;
    const { e, i, p } = item;
    // 太線で `6 4` のままだと刻みが詰まって実線に見えるので、太いときは広げる
    const thick  = isThickLink(e.style);
    const stroke = e.color || LINK_COLOR;
    const dash = isDashedLink(e.style)
      ? (thick ? ' stroke-dasharray="10 6"' : ' stroke-dasharray="6 4"')
      : '';
    // 見た目だけ角丸＋またぎにする。当たり判定（class="sl-hit"）は直角のままでよい
    const shown = decoratePath(pathSegmentsOf(p.d), hopsBy.get(i) || []) || p.d;
    out.push(`<g>`);
    out.push(`<path class="sl-hit" d="${p.d}" fill="none" stroke="transparent" stroke-width="14" data-pick="link" data-idx="${i}"></path>`);
    out.push(`<path d="${shown}" fill="none" stroke="${esc(stroke)}" stroke-width="${thick ? 3 : 1.6}"${dash} stroke-linecap="round" stroke-linejoin="round" data-pick="link" data-idx="${i}"></path>`);
    out.push(arrowHead(p.tip, stroke, thick));
    out.push(`</g>`);
  });
  // ラベルは全部の線を引いてから置く。線と一緒に描くと、後から引いた線が文字の上を通ることがある
  linkRenders.forEach(item=>{
    if(!item) return;
    const { e, i, p } = item;
    if(e.label){
      const tw = labelPixelWidth(e.label);
      out.push(`<rect x="${p.mid.x - tw/2}" y="${p.mid.y - 9}" width="${tw}" height="18" rx="4" fill="#FFFFFF" stroke="${esc(e.color || '#D3E1EF')}" data-pick="link" data-idx="${i}"></rect>`);
      out.push(`<text x="${p.mid.x}" y="${p.mid.y + 4}" text-anchor="middle" font-size="11" fill="#3C516C" data-pick="link" data-idx="${i}">${esc(e.label)}</text>`);
    }
  });

  // 図形
  lay.boxes.forEach(b=>{
    const n = b.node;
    const fill = n.color || '#FFFFFF';
    const lines = isDot(n.shape) ? null : wrapLabel(n.label, n.shape === 'decision' ? 12 : 16, 3);
    out.push(`<g data-pick="node" data-idx="${b.index}">`);
    /* 図形の大きさは固定なので、3行に入らない文字は「…」で切っている。
       切れた分はマウスを乗せれば全文が出るよう <title> を入れる（SVG標準のツールチップ）。
       読み上げソフトの名前にもなる。印刷には出ないが、読むのは画面が主なので足りる。 */
    if(lines && wrapTruncated(lines)) out.push(`<title>${esc(n.label)}</title>`);
    out.push(shapeElement(b, n.shape, fill));
    if(isDot(n.shape)){
      // ●の中には文字を入れず、ラベルがあるときだけ真下に添える。
      // ●から出る線はこのラベルの真上を通るので、接続ラベルと同じ白い箱を敷く。
      // 箱が無いと、線が文字を縦に貫いて読めない。
      if(n.label){
        const tw = labelPixelWidth(n.label);
        const cx = b.x + b.w / 2, base = b.y + b.h + 13;
        out.push(`<rect x="${cx - tw/2}" y="${base - 13}" width="${tw}" height="${LABEL_BOX_H}" rx="4" fill="#FFFFFF" stroke="#D3E1EF"></rect>`);
        out.push(`<text x="${cx}" y="${base}" text-anchor="middle" font-size="11" fill="#3C516C">${esc(n.label)}</text>`);
      }
    }else{
      lines.forEach((ln, i)=>{
        const y = b.y + b.h/2 + (i - (lines.length-1)/2) * 15 + 5;
        out.push(`<text x="${b.x + b.w/2}" y="${y}" text-anchor="middle" font-size="12" fill="#16233A">${esc(ln)}</text>`);
      });
    }
    out.push(`</g>`);
  });

  out.push(`</g></svg>`);
  if(report) report.shortBy = shortBy;
  return out.join('');
}

/* ============ 公開API ============ */
function render(code){
  const parsed = parseCode(code);
  if(parsed.errors.length){
    return { ok:false, svg:'', width:0, height:0, errors:parsed.errors, state:parsed.state };
  }
  try{
    const report = {};
    let svg = drawSvg(parsed.state, null, report);
    // 1周目で帯に収まらなかったラベルがあれば、そのレーンだけ広げて引き直す
    let pads = new Map(), rep = report;
    if(report.shortBy && report.shortBy.size){ pads = report.shortBy; rep = {}; svg = drawSvg(parsed.state, pads, rep); }
    // 余白が足りずに線を離せなかったら、そのレーンを線1本分ずつ広げて引き直す。重なりが減らなければ広げない
    const tried = new Map(pads), triedLead = new Map();
    for(let n = 0; n < 4 && rep.clash && (rep.clashLanes.size || rep.clashLeads.size); n++){
      rep.clashLanes.forEach(id=> tried.set(id, Math.max(LAYOUT.gapCross, tried.get(id) || 0) + TRACK_SEP));
      rep.clashLeads.forEach(id=> triedLead.set(id, (triedLead.get(id) || 0) + TRACK_SEP));
      const r2 = {}, s2 = drawSvg(parsed.state, tried, r2, triedLead);
      if(r2.clash < rep.clash){ svg = s2; rep = r2; }
      else if(!r2.clashLanes.size && !r2.clashLeads.size) break;
    }
    const m = svg.match(/width="(\d+(?:\.\d+)?)" height="(\d+(?:\.\d+)?)"/);
    return {
      ok:true, svg,
      width: m ? Number(m[1]) : 0, height: m ? Number(m[2]) : 0,
      errors:[], state:parsed.state,
    };
  }catch(err){
    return { ok:false, svg:'', width:0, height:0, errors:[String(err && err.message ? err.message : err)], state:parsed.state };
  }
}
function renderTo(target, code){
  const el = typeof target === 'string' ? document.querySelector(target) : target;
  const result = render(code);
  if(el) el.innerHTML = result.ok ? result.svg : '';
  return result;
}

return {
  VERSION: '1.5.2',
  SHAPES,
  LINK_STYLES,
  LINK_COLOR,
  isDot,
  parse: parseCode,
  generate: generateCode,
  computeLayout,
  drawSvg,
  render,
  renderTo,
};

});
