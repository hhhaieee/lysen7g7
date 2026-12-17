// 潮流AV 站源模块 · 星星夜剧 / 真果鉴 「模块 API 1」 · v1.10
//
//   列表  /zh/{分类}_list/all/{n}.html          每页 24 条
//   搜索  /zh/fc_search/all/{kw}/{n}.html
//   详情  /zh/{分类}_content/{id}/{番号}.html
//   播放  详情页 mvarr 密文 → 解码 → AES-CBC → play.php?id= → m3u8
//
// ── v1.09 修的问题（相对 1.0.8）──────────────────────────────────
// 1. 返回字段名改了：宿主认 items / hasMore，1.0.8 给的是 list / totalPage，
//    所以列表和搜索在宿主里全是空的。现在统一 { items, hasMore }。
// 2. 播放地址在 1.0.8 里靠宿主的 host.aesCbcDecrypt，宿主不给这个接口就整片解不出来。
//    现在模块自带纯 JS 的 AES-128-CBC + base64 + UTF-8，不依赖宿主任何加密接口。
// 3. 密文解析换成按 mvarr[key] 整块取：旧代码扫"最长的一串字母数字"，遇到
//    分隔符是字母的密文（本站用 x 分隔）就会误判、当成"站方没下发密文"。
// 4. 每条线路单独成一集（1080P / 720P）。哪条解不出来会自动退到另一条，
//    不会出现"点进去黑屏"。全部解不出来才报错。
// 5. 15 个镜像域名轮换 + 记住能用的那个；撞上校验页/广告跳板自动重试换域名。
// 6. 分类认不出来一律回落到中文字幕（宿主常传 new / latest / 空值），不会整页报错。
// 7. 列表加短缓存和请求间隔，宿主连着预取多个分区时不容易被限流。
//
// 模块函数必须同步，不能 async/await。

var MODULE_VERSION = '1.11';

// ── 镜像域名池：按可用性自动切换，成功的会被记住 ──────────────────
var HOSTS = [
  'https://mjv011.com',
  'https://mjv001.com',
  'https://mjv012.com',
  'https://mjv009.com',
  'https://mjv002.com',
  'https://mjv013.com',
  'https://mjv010.com',
  'https://mjv003.com',
  'https://mjv004.com',
  'https://mjv005.com',
  'https://mjv006.com',
  'https://mjv007.com',
  'https://mjv008.com',
  'https://mjv014.com',
  'https://mjv015.com'
];

// ── 分区（全部实测存在）────────────────────────────────────────
var CATEGORIES = [
  { id: 'chinese', name: '中文字幕' },
  { id: 'censored', name: '有碼AV' },
  { id: 'uncensored', name: '無碼AV' },
  { id: 'reducing-mosaic', name: '無碼破解' },
  { id: 'amateurjav', name: '素人AV' },
  { id: 'dt', name: '國產自拍' },
  { id: 'animation', name: 'H動畫' },
  { id: 'CensoredAnimation', name: 'H有碼動畫' },
  { id: 'UncensoredAnimation', name: 'H無碼動畫' },
  { id: 'tdAnimation', name: 'H_3D動畫' }
];

var CAT_ALIAS = {
  home: 'chinese', all: 'chinese', new: 'chinese', latest: 'chinese',
  hot: 'censored', popular: 'censored', 'most-popular': 'censored',
  newrelease: 'chinese', 'new-release': 'chinese',
  sub: 'chinese', subtitle: 'chinese', 'chinese-subtitle': 'chinese', 'chinese-sub': 'chinese',
  censoredav: 'censored', mosaic: 'censored',
  uncensoredav: 'uncensored', 'no-mosaic': 'uncensored',
  amateur: 'amateurjav', amateur2: 'amateurjav',
  chinese2: 'dt', guochan: 'dt', 'domestic': 'dt',
  anime: 'animation', 'h-anime': 'animation',
  '3d': 'tdAnimation', 'h3d': 'tdAnimation'
};

var GATE_PATHS = [
  '/zh/chinese_IamOverEighteenYearsOld/19/index.html',
  '/zh/censored_IamOverEighteenYearsOld/19/index.html',
  '/zh/uncensored_IamOverEighteenYearsOld/19/index.html'
];

var BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
  'Upgrade-Insecure-Requests': '1'
};

var COOKIE_BASE = 'YES_Eighteen=IamOverEighteenYearsOld';

// 片源 CDN 有防盗链：分片必须带 mjv 系域名的 Referer 才出流（实测任意 mjv0XX 都放行）。
// 这里固定用主域名，站点换镜像也不影响播放。
var MEDIA_REFERER = 'https://mjv011.com/';

// ── 运行状态（宿主每次调用可能重载模块，所以同步落一份到宿主缓存）────
var mem = {};

function loadSt() {
  if (mem.ready) return mem;
  var st = null;
  try {
    if (host.loadState) st = host.loadState('session');
  } catch (e) { st = null; }
  if (!st) {
    try {
      if (host.cacheGet) st = host.cacheGet('cl:session');
    } catch (e) { st = null; }
  }
  if (st && typeof st === 'string') {
    try { st = JSON.parse(st); } catch (e) { st = null; }
  }
  mem = {
    ready: true,
    hostIdx: 0,
    host: '',
    cookie: COOKIE_BASE,
    bad: {},
    lastHit: 0
  };
  if (st && typeof st === 'object') {
    mem.host = String(st.host || '');
    mem.hostIdx = Number(st.hostIdx) || 0;
    mem.cookie = String(st.cookie || COOKIE_BASE);
  }
  return mem;
}

function saveSt() {
  var pack = { host: mem.host, hostIdx: mem.hostIdx, cookie: mem.cookie };
  try { if (host.saveState) host.saveState('session', pack); } catch (e) { /* 忽略 */ }
  try { if (host.cacheSet) host.cacheSet('cl:session', pack); } catch (e) { /* 忽略 */ }
}

function curHost() {
  var st = loadSt();
  if (st.host) return st.host;
  return HOSTS[st.hostIdx % HOSTS.length];
}

function rotateHost() {
  var st = loadSt();
  if (st.host) st.bad[st.host] = 1;
  st.host = '';
  st.hostIdx = (st.hostIdx + 1) % HOSTS.length;
  saveSt();
}

function markGood(h) {
  var st = loadSt();
  st.host = h;
  saveSt();
}

// ── 宿主接口兜底（某些宿主不给这些方法，不能让整个模块崩）────────
function srcId() {
  try { return String(host.source || 'chaoliu'); } catch (e) { return 'chaoliu'; }
}

function dramaIdOf(sid) {
  try { if (host.dramaId) return host.dramaId(sid); } catch (e) { /* 忽略 */ }
  return srcId() + ':' + sid;
}

function chapterIdOf(sid, tag) {
  try { if (host.chapterId) return host.chapterId(sid, tag); } catch (e) { /* 忽略 */ }
  return srcId() + ':' + sid + ':' + tag;
}

// ── 小工具 ────────────────────────────────────────────────────
function stripTags(s) {
  return String(s == null ? '' : s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function unesc(s) {
  return stripTags(
    String(s == null ? '' : s)
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/&#8217;/g, "'")
      .replace(/&nbsp;/g, ' ')
  );
}

function absUrl(base, u) {
  var s = String(u == null ? '' : u).trim();
  if (!s) return '';
  if (s.indexOf('//') === 0) return 'https:' + s;
  if (/^https?:/i.test(s)) return s;
  if (s.charAt(0) === '/') return base + s;
  return base + '/' + s;
}

function toPath(u) {
  if (!u) return '/';
  if (/^https?:/i.test(u)) {
    var m = String(u).match(/^https?:\/\/[^\/]+(\/.*)?$/i);
    return (m && m[1]) || '/';
  }
  return u.charAt(0) === '/' ? u : '/' + u;
}

function sleepMs(ms) {
  var end = Number(new Date().getTime()) + ms;
  while (Number(new Date().getTime()) < end) { /* 同步等待，避免宿主并发预取时被限流 */ }
}

// ── 请求：域名轮换 + 年龄门 + 校验页识别 ─────────────────────────
function jarMerge(st, setCookie) {
  if (!setCookie) return;
  var raw = String(setCookie);
  var parts = raw.split(/,(?=\s*[A-Za-z0-9_\-]+=)/);
  var jar = {};
  String(st.cookie || '')
    .split(';')
    .forEach(function (kv) {
      var i = kv.indexOf('=');
      if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
    });
  for (var i = 0; i < parts.length; i++) {
    var m = parts[i].match(/([A-Za-z0-9_\-]+)=([^;]*)/);
    if (m) jar[m[1]] = m[2];
  }
  if (!jar.YES_Eighteen) jar.YES_Eighteen = 'IamOverEighteenYearsOld';
  var out = [];
  for (var k in jar) out.push(k + '=' + jar[k]);
  st.cookie = out.join('; ');
}

function isGate(body) {
  var s = String(body || '');
  if (!s) return false;
  if (s.indexOf('scale_content') >= 0) return true;
  if (s.length < 9000 && s.indexOf('IamOverEighteenYearsOld') >= 0) return true;
  return false;
}

function isJunk(body) {
  var s = String(body || '');
  if (!s || s.length < 300) return true;
  if (isGate(s)) return false;
  if (s.indexOf('_content/') >= 0 || s.indexOf('_list/') >= 0) return false;
  if (s.indexOf('mvarr') >= 0 || s.indexOf('play.php') >= 0) return false;
  if (/class=['"]posts?['"]/i.test(s)) return false;
  if (s.indexOf('application/ld+json') >= 0) return false;
  // 剩下的是广告跳板 / 空壳页
  return true;
}

function rawFetch(url, referer, timeoutMs, limit) {
  var st = loadSt();
  var headers = {};
  for (var k in BROWSER_HEADERS) headers[k] = BROWSER_HEADERS[k];
  headers.Referer = referer || (url.match(/^https?:\/\/[^\/]+/) || [''])[0] + '/';
  headers.Cookie = st.cookie || COOKIE_BASE;
  var res = null;
  try {
    res = host.fetch({
      url: url,
      method: 'GET',
      headers: headers,
      timeoutMs: timeoutMs || 20000,
      anyStatus: true,
      followRedirects: true,
      limit: limit || 6 * 1024 * 1024
    });
  } catch (e) {
    return { status: 0, body: '', err: String((e && e.message) || e) };
  }
  if (!res) return { status: 0, body: '', err: 'no-response' };
  var h = res.headers || {};
  jarMerge(st, h['set-cookie'] || h['Set-Cookie'] || '');
  return { status: Number(res.status) || 0, body: String(res.body == null ? '' : res.body) };
}

function passGate(referer) {
  var st = loadSt();
  for (var i = 0; i < GATE_PATHS.length; i++) {
    var h = curHost();
    var r = rawFetch(h + GATE_PATHS[i], referer || h + '/');
    if (r.status >= 200 && r.status < 400 && r.body && !isGate(r.body)) {
      saveSt();
      return true;
    }
  }
  saveSt();
  return false;
}

// 取页面：失败自动换域名重试
function getPage(path, referer, tries) {
  var n = Math.max(1, Number(tries) || 3);
  var lastErr = '';
  var p = toPath(path);
  for (var i = 0; i < n; i++) {
    var h = curHost();
    if (i > 0) {
      rotateHost();
      h = curHost();
      sleepMs(220);
    }
    var r = rawFetch(h + p, referer || h + '/');
    if (!r.status && r.err) { lastErr = '网络不可达'; continue; }
    if (r.status === 404) throw new Error('页面不存在，可能已下架');
    if (r.status === 403 || r.status === 429 || r.status === 503) { lastErr = '站点限流'; continue; }
    if (r.status >= 400) { lastErr = 'HTTP ' + r.status; continue; }
    if (!r.body) { lastErr = '返回空页'; continue; }
    if (isGate(r.body)) {
      passGate(referer);
      var r2 = rawFetch(h + p, referer || h + '/');
      if (r2.status === 200 && r2.body && !isGate(r2.body) && !isJunk(r2.body)) {
        markGood(h);
        return { html: r2.body, host: h };
      }
      lastErr = '站点校验';
      continue;
    }
    if (isJunk(r.body)) { lastErr = '遇到跳板页'; continue; }
    markGood(h);
    return { html: r.body, host: h };
  }
  throw new Error('连不上潮流AV' + (lastErr ? '（' + lastErr + '，已自动换线路）' : ''));
}

// ── 列表解析 ──────────────────────────────────────────────────
function normCategory(category) {
  var c = String(category == null ? '' : category).trim();
  if (!c) return 'chinese';
  for (var i = 0; i < CATEGORIES.length; i++) {
    if (CATEGORIES[i].id.toLowerCase() === c.toLowerCase()) return CATEGORIES[i].id;
  }
  var alias = CAT_ALIAS[c.toLowerCase()];
  if (alias) return alias;
  return 'chinese';
}

function listPath(catId, page) {
  return '/zh/' + catId + '_list/all/' + (page > 1 ? page : 1) + '.html';
}

function parseList(html, base) {
  var s = String(html || '');
  var out = [];
  var seen = {};
  var parts = s.split(/<div\s+class=['"]post/i);
  for (var i = 1; i < parts.length; i++) {
    var seg = parts[i].slice(0, 3000);
    var m = seg.match(/href=['"](?:https?:)?\/\/[^'"]*?\/zh\/([A-Za-z0-9\-]+)_content\/(\d+)\/([^'"\/?#]+?)\.html/i);
    if (!m) m = seg.match(/href=['"]\/?zh\/([A-Za-z0-9\-]+)_content\/(\d+)\/([^'"\/?#]+?)\.html/i);
    if (!m) continue;
    var sid = m[1] + '_content/' + m[2] + '/' + m[3];
    if (seen[sid]) continue;
    seen[sid] = 1;
    var title = '';
    var tm = seg.match(/<h3[^>]*>[\s\S]{0,200}?<a[^>]*>([\s\S]{1,400}?)<\/a>/i);
    if (!tm) tm = seg.match(/<h3[^>]*>([\s\S]{1,400}?)<\/h3>/i);
    if (tm) title = unesc(tm[1]);
    if (!title) title = m[3].replace(/-/g, ' ');
    var cover = '';
    var imgTag = seg.match(/<img[^>]*>/i);
    if (imgTag) {
      var cm = imgTag[0].match(/(?:data-original|data-src|src)=['"]([^'"]+)['"]/i);
      if (cm && cm[1] && cm[1].indexOf('data:') !== 0) cover = absUrl(base, cm[1]);
    }
    if (!cover) {
      var vm = seg.match(/poster=['"]([^'"]+)['"]/i);
      if (vm) cover = absUrl(base, vm[1]);
    }
    out.push({ sourceId: sid, title: title, cover: cover });
  }
  // 兜底：页面模板换版时按链接硬捞
  if (!out.length) {
    var re = /href=['"](?:https?:)?\/\/[^'"]*?\/zh\/([A-Za-z0-9\-]+)_content\/(\d+)\/([^'"\/?#]+?)\.html[^>]*>([\s\S]{0,200}?)<\/a>/gi;
    var mm;
    while ((mm = re.exec(s))) {
      var id2 = mm[1] + '_content/' + mm[2] + '/' + mm[3];
      if (seen[id2]) continue;
      seen[id2] = 1;
      out.push({ sourceId: id2, title: unesc(mm[4]) || mm[3].replace(/-/g, ' '), cover: '' });
    }
  }
  return out;
}

function maxPage(html) {
  var mx = 1;
  var re = /_list\/all\/(\d+)\.html/gi;
  var m;
  while ((m = re.exec(String(html || '')))) {
    var n = Number(m[1]);
    if (n > mx) mx = n;
  }
  var re2 = /fc_search\/all\/[^\/]+\/(\d+)\.html/gi;
  while ((m = re2.exec(String(html || '')))) {
    var n2 = Number(m[1]);
    if (n2 > mx) mx = n2;
  }
  return mx;
}

function toDrama(item) {
  return {
    id: dramaIdOf(item.sourceId),
    source: srcId(),
    sourceId: item.sourceId,
    title: item.title,
    name: item.title,
    cover: item.cover,
    coverUrl: item.cover,
    channelName: '潮流AV',
    totalEpisode: 1,
    episodeCount: 1
  };
}

// 短缓存：宿主连着预取多个分区时少打几次站点
function cacheGet(k) {
  try {
    if (host.cacheGet) return host.cacheGet(k);
  } catch (e) { /* 忽略 */ }
  return mem['ck:' + k] || null;
}

function cacheSet(k, v) {
  mem['ck:' + k] = v;
  try {
    if (host.cacheSet) host.cacheSet(k, v);
  } catch (e) { /* 忽略 */ }
}

// ── 详情页 ────────────────────────────────────────────────────
function ldJson(html) {
  var m = String(html || '').match(/<script[^>]*type=['"]application\/ld\+json['"][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return {};
  try {
    var d = JSON.parse(m[1]);
    if (Object.prototype.toString.call(d) === '[object Array]') {
      for (var i = 0; i < d.length; i++) if (d[i] && d[i].name) return d[i];
      return d[0] || {};
    }
    return d || {};
  } catch (e) {
    return {};
  }
}

function fieldAfter(html, label) {
  var s = String(html || '');
  var i = s.indexOf(label);
  if (i < 0) return '';
  var seg = s.slice(i, i + 400);
  var m = seg.match(/<a[^>]*>([\s\S]{1,60}?)<\/a>/i);
  if (m) {
    var t = unesc(m[1]);
    if (t && t.indexOf(label) < 0) return t;
  }
  m = seg.match(/[:：]([\s\S]{1,80}?)(?:<|\n)/);
  return m ? unesc(m[1]) : '';
}

// ===== 演员/片名文本清洗（v1.10）=====
// 说明：本模块不提供 actresses() 接口，演员由宿主 native 从简介「女優：」文本
// 兜底提取。分类标签词（中字/字幕/无码…）常被站点拼进这一段，会被整串当成
// 演员名（“吉高寧寧 中字”），还会让头像的外部回退查不到。这里只做保守过滤：
// 按分隔符拆段，剔除整段等于噪声词的片段，其余人名原样保留，不繁简转换、不重排。
var CAST_NOISE_RE = /^(中字|中文字幕|字幕|中文|無碼|无码|有碼|有码|破解|无码破解|素人|國產|国产|自拍|高清|完整版|動畫|动画|同人|3D|4K|1080P|720P|新作|推荐|熱門|热门)$/i;

// 演员字段：按分隔符拆段，剔除纯噪声段，保留人名片段。
function cleanCastText(s) {
  var v = String(s == null ? '' : s).trim();
  if (!v) return '';
  var parts = v.split(/[\s,，、\/|·・]+/);
  var kept = [];
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].trim();
    if (!p || CAST_NOISE_RE.test(p)) continue;
    kept.push(p);
  }
  return kept.join(' ');
}

// 片名/简介里的纯噪声方括号（如【中字】）会被宿主的标题方括号规则误当演员，
// 仅剔除这类整段噪声方括号，其余方括号（作品名标注）保留。
function stripNoiseBrackets(s) {
  return String(s == null ? '' : s)
    .replace(/[【\[]\s*(中字|中文字幕|字幕|中文|無碼|无码|有碼|有码|破解|素人|國產|国产)\s*[\]】]/gi, '')
    .trim();
}

// 简介文本：把作为独立 token 出现的噪声词去掉（保留句子其它部分）。
function stripNoiseTokens(s) {
  return String(s == null ? '' : s)
    .replace(/(^|[\s,，、\/|（(【\[])(中字|中文字幕|字幕|中文|無碼|无码|有碼|有码|破解|素人|國產|国产|自拍|高清|完整版)(?=$|[\s,，、\/|）)】\]])/gi, '$1');
}

// 播放密文：mvarr['10_1'] = [[id, 密文, iframe前缀, play.php前缀, '', 尾巴], ...]
function parseLines(html) {
  var s = String(html || '');
  var out = [];
  var seen = {};
  var re = /mvarr\[['"]?([\w.]+)['"]?\]\s*=\s*\[([\s\S]*?)\];/g;
  var m;
  while ((m = re.exec(s))) {
    var key = m[1];
    if (seen[key]) continue;
    var body = m[2];
    var em = body.match(/['"]([0-9a-zA-Z]{40,})['"]/);
    if (!em) continue;
    var pm = body.match(/['"]([^'"]*play\.php[^'"]*)['"]/);
    var res = 720;
    if (/1080/.test(key)) res = 1080;
    else if (/480/.test(key)) res = 480;
    else if (/720/.test(key)) res = 720;
    seen[key] = 1;
    out.push({
      key: key,
      enc: em[1],
      pre: pm ? pm[1] : '/js/player/play.php?numresolution=' + res + '&id=',
      res: res
    });
  }
  out.sort(function (a, b) { return b.res - a.res; });
  return out;
}

function constsOf(html) {
  var s = String(html || '');
  var c = { key: '3695640286d8c9ea', iv: 'a5bafbcb86bd8ff8', base: 23, xor: 20 };
  var m = s.match(/hdddedd252\s*=\s*'([0-9a-f]{16})'/i) || s.match(/argdeqweqweqwe\s*=\s*'([0-9a-f]{16})'/i) || s.match(/hdddedf252\s*=\s*'([0-9a-f]{16})'/i);
  if (m) c.key = m[1];
  m = s.match(/hdddedg252\s*=\s*'([0-9a-f]{16})'/i) || s.match(/argdeqweqweqww\s*=\s*'([0-9a-f]{16})'/i);
  if (m) c.iv = m[1];
  m = s.match(/hcdeedg252\s*=\s*(\d{1,2})/i) || s.match(/hcdeedf252\s*=\s*(\d{1,2})/i);
  if (m) c.base = Number(m[1]);
  m = s.match(/hadeedg252\s*=\s*(\d{1,2})/i) || s.match(/hadeedf252\s*=\s*(\d{1,2})/i);
  if (m) c.xor = Number(m[1]);
  if (!(c.base >= 2 && c.base <= 25)) c.base = 23;
  if (!(c.xor >= 0 && c.xor <= 64)) c.xor = 20;
  return c;
}

// ══════════════════════════════════════════════════════════════
// 纯 JS 的 AES-128-CBC 解密（不依赖宿主任何加密接口）
// ══════════════════════════════════════════════════════════════
var SBOX = [
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
];

var INV_SBOX = (function () {
  var a = new Array(256);
  for (var i = 0; i < 256; i++) a[SBOX[i]] = i;
  return a;
})();

function xtime(a) { return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff; }
function mul(a, b) {
  var r = 0;
  while (b) {
    if (b & 1) r ^= a;
    a = xtime(a);
    b >>= 1;
  }
  return r & 0xff;
}

function expandKey(key) {
  var w = [], i;
  for (i = 0; i < 4; i++) w[i] = (key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3];
  var rcon = 1;
  for (i = 4; i < 44; i++) {
    var t = w[i - 1];
    if (i % 4 === 0) {
      t = ((t << 8) | (t >>> 24)) & 0xffffffff;
      t = (SBOX[(t >>> 24) & 0xff] << 24) | (SBOX[(t >>> 16) & 0xff] << 16) | (SBOX[(t >>> 8) & 0xff] << 8) | SBOX[t & 0xff];
      t ^= rcon << 24;
      rcon = xtime(rcon);
    }
    w[i] = (w[i - 4] ^ t) >>> 0;
  }
  return w;
}

function decryptBlock(kw, input) {
  var s = [], i;
  for (i = 0; i < 16; i++) s[i] = input[i];
  // AddRoundKey (round 10)
  for (i = 0; i < 4; i++) {
    var k = kw[40 + i];
    s[4 * i] ^= (k >>> 24) & 0xff;
    s[4 * i + 1] ^= (k >>> 16) & 0xff;
    s[4 * i + 2] ^= (k >>> 8) & 0xff;
    s[4 * i + 3] ^= k & 0xff;
  }
  for (var round = 9; round >= 0; round--) {
    // InvShiftRows：第 r 行循环右移 r 位
    var t = s.slice(0);
    for (var r = 1; r < 4; r++) {
      for (var c = 0; c < 4; c++) t[4 * ((c + r) % 4) + r] = s[4 * c + r];
    }
    // InvSubBytes
    for (i = 0; i < 16; i++) t[i] = INV_SBOX[t[i]];
    // AddRoundKey
    for (i = 0; i < 4; i++) {
      var kk = kw[round * 4 + i];
      t[4 * i] ^= (kk >>> 24) & 0xff;
      t[4 * i + 1] ^= (kk >>> 16) & 0xff;
      t[4 * i + 2] ^= (kk >>> 8) & 0xff;
      t[4 * i + 3] ^= kk & 0xff;
    }
    if (round > 0) {
      // InvMixColumns
      for (i = 0; i < 4; i++) {
        var a0 = t[4 * i], a1 = t[4 * i + 1], a2 = t[4 * i + 2], a3 = t[4 * i + 3];
        t[4 * i] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
        t[4 * i + 1] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
        t[4 * i + 2] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
        t[4 * i + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
      }
    }
    s = t;
  }
  return s;
}

function encStr(s) {
  // UTF-8 编码成字节数组
  var out = [];
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff) {
      var c2 = s.charCodeAt(++i);
      var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return out;
}

function decStr(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; ) {
    var b = bytes[i];
    if (b < 0x80) { out += String.fromCharCode(b); i += 1; }
    else if (b >= 0xc0 && b < 0xe0) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if (b >= 0xe0 && b < 0xf0) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f));
      i += 3;
    } else if (b >= 0xf0) {
      var cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      i += 4;
    } else { i += 1; }
  }
  return out;
}

var B64MAP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function b64ToBytes(s) {
  var clean = String(s || '').replace(/[^A-Za-z0-9+\/=]/g, '');
  var out = [];
  var buf = 0, bits = 0;
  for (var i = 0; i < clean.length; i++) {
    var ch = clean.charAt(i);
    if (ch === '=') break;
    var v = B64MAP.indexOf(ch);
    if (v < 0) continue;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xff);
    }
  }
  return out;
}

function aesCbcDecryptUtf8(cipherB64, keyStr, ivStr) {
  var raw = b64ToBytes(cipherB64);
  if (raw.length < 16) return '';
  var n = raw.length - (raw.length % 16);
  var kw = expandKey(encStr(keyStr));
  var iv = encStr(ivStr);
  var prev = iv.slice(0, 16);
  var plain = [];
  for (var off = 0; off < n; off += 16) {
    var block = raw.slice(off, off + 16);
    var dec = decryptBlock(kw, block);
    for (var i = 0; i < 16; i++) plain.push(dec[i] ^ prev[i]);
    prev = block;
  }
  var pad = plain.length ? plain[plain.length - 1] : 0;
  if (pad > 0 && pad <= 16 && pad <= plain.length) plain = plain.slice(0, plain.length - pad);
  return decStr(plain);
}

// 密文 → 播放 id
function decodePlayId(enc, c) {
  var base = c.base, xor = c.xor;
  var sep = String.fromCharCode(97 + base);
  var parts = String(enc || '').split(sep);
  var b64 = '';
  for (var i = 0; i < parts.length; i++) {
    var v = parseInt(parts[i], base);
    if (!isFinite(v) || isNaN(v)) return '';
    b64 += String.fromCharCode((v ^ xor) & 0xff);
  }
  var id = aesCbcDecryptUtf8(b64, c.key, c.iv);
  id = String(id || '').replace(/[^A-Za-z0-9\-_.]/g, '');
  return id;
}

// ── 播放页取流 ─────────────────────────────────────────────────
function streamsOf(html) {
  var s = String(html || '');
  var out = [];
  var seen = {};
  var re = /(?:https?:)?\/\/[^'"\s<>\\]+?\.(?:m3u8|mp4)[^'"\s<>\\]*/gi;
  var m;
  while ((m = re.exec(s))) {
    var u = m[0];
    if (u.indexOf('//') === 0) u = 'https:' + u;
    if (seen[u]) continue;
    seen[u] = 1;
    out.push(u);
  }
  out.sort(function (a, b) {
    var am = /m3u8/i.test(a) ? 1 : 0;
    var bm = /m3u8/i.test(b) ? 1 : 0;
    return bm - am;
  });
  return out;
}

function tryPlay(hostBase, line, consts, pageUrl) {
  var pid = decodePlayId(line.enc, consts);
  if (!pid) return '';
  var pre = line.pre || '/js/player/play.php?numresolution=' + (line.res || 1080) + '&id=';
  var url;
  if (pre.indexOf('//') === 0) url = 'https:' + pre + pid;
  else if (pre.charAt(0) === '/') url = hostBase + pre + pid;
  else url = 'https://' + pre + pid;
  var r = rawFetch(url, pageUrl, 15000, 2 * 1024 * 1024);
  if (r.status !== 200 || !r.body) return '';
  var list = streamsOf(r.body);
  return list.length ? list[0] : '';
}

function sourceIdOf(task) {
  var id = '';
  var d = String((task && task.dramaId) || '');
  var prefix = srcId() + ':';
  if (d.indexOf(prefix) === 0) id = d.slice(prefix.length);
  if (!id && task && task.chapter && task.chapter.id) {
    var cid = String(task.chapter.id);
    if (cid.indexOf(prefix) === 0) {
      var rest = cid.slice(prefix.length);
      var parts = rest.split(':');
      if (parts.length >= 2) {
        parts.pop();
        id = parts.join(':');
      }
    }
  }
  if (!id && task && task.chapter && task.chapter.videoUrl) {
    id = String(task.chapter.videoUrl).split('|')[0];
  }
  return String(id || '').replace(/^\/+|\/+$/g, '').replace(/\.html$/, '');
}

function lineKeyOf(task) {
  var vu = String((task && task.chapter && task.chapter.videoUrl) || '');
  var bar = vu.indexOf('|');
  return bar > 0 ? vu.slice(bar + 1) : '';
}

// ══════════════════════════════════════════════════════════════
// 模块 API
// ══════════════════════════════════════════════════════════════

// ===== 演员功能（主演阵容 + 演员作品页）· v1.11 =====
// App 同时检测到 actresses + actressWorks 才启用；manifest 不声明 actresses。
// slug 保持 UTF-8 百分号编码（%XX）：App 的 parseUrl.path 保留编码，解码后的中文/日文
// 会让作品页报"不支持"。全部纯 JS 实现，不依赖宿主 utf8Encode/decode。
// 站点波动或字段缺失一律安全降级为空，绝不 throw。
var __pxSlugRe = /^(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+$/;
var __pxSortAlias = {
  release: 'release', released: 'release', new: 'release', time: 'release',
  views: 'views', view: 'views', hot: 'views', play: 'views', hits: 'views'
};
function __pxUtf8Bytes(s) {
  var out = [], i, c;
  s = String(s == null ? '' : s);
  for (i = 0; i < s.length; i++) {
    c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      var c2 = s.charCodeAt(++i);
      var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return out;
}
function __pxSlugOf(name) {
  var hex = '0123456789ABCDEF', slug = '', bytes = __pxUtf8Bytes(name), b;
  for (var i = 0; i < bytes.length; i++) {
    b = bytes[i] & 0xff;
    if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) ||
        (b >= 0x30 && b <= 0x39) || b === 0x2e || b === 0x5f || b === 0x7e || b === 0x2d) {
      slug += String.fromCharCode(b);
    } else {
      slug += '%' + hex[(b >> 4) & 0xf] + hex[b & 0xf];
    }
  }
  return slug;
}
function __pxDecodeSlug(slug) {
  var t = String(slug == null ? '' : slug).trim();
  if (!t || !__pxSlugRe.test(t)) return '';
  var bytes = [], i;
  for (i = 0; i < t.length; i++) {
    if (t.charAt(i) === '%' && i + 2 < t.length) { bytes.push(parseInt(t.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(t.charCodeAt(i));
  }
  var out = '', j = 0, b;
  while (j < bytes.length) {
    b = bytes[j];
    if (b < 0x80) { out += String.fromCharCode(b); j += 1; }
    else if (b >= 0xc0 && b < 0xe0) { out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[j + 1] & 0x3f)); j += 2; }
    else if (b >= 0xe0 && b < 0xf0) { out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[j + 1] & 0x3f) << 6) | (bytes[j + 2] & 0x3f)); j += 3; }
    else if (b >= 0xf0) {
      var cp = ((b & 0x07) << 18) | ((bytes[j + 1] & 0x3f) << 12) | ((bytes[j + 2] & 0x3f) << 6) | (bytes[j + 3] & 0x3f);
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)); j += 4;
    } else j += 1;
  }
  return out;
}
function __pxNames(text) {
  var parts = String(text == null ? '' : text).split(/[\s,，、\/|;；]+/), out = [];
  for (var i = 0; i < parts.length; i++) {
    var n = parts[i].trim();
    if (n && Array.from(n).length <= 48) out.push(n);
  }
  return out;
}
function __pxActresses(sourceId) {
  try {
    var sid = String(sourceId == null ? '' : sourceId).trim();
    var pre = srcId() + ':';
    if (sid.indexOf(pre) === 0) sid = sid.slice(pre.length);
    sid = sid.replace(/^\/+|\/+$/g, '').replace(/\.html$/, '');
    if (!sid) return { items: [] };
    var ck = 'cl:pxactress:' + sid;
    var cached = cacheGet(ck);
    if (Array.isArray(cached)) return { items: cached };
    var got = getPage('/zh/' + sid + '.html', null, 3);
    var html = got.html;
    // 从「女優」标签段抓所有 <a> 人名（原 detail 只取第一个，会漏演员）
    var names = [];
    var ci = html.indexOf('女優');
    if (ci >= 0) {
      var seg = html.slice(ci, ci + 800);
      var re = /<a[^>]*>([\s\S]{1,80}?)<\/a>/gi, am;
      while ((am = re.exec(seg))) {
        var t = cleanCastText(unesc(am[1]));
        if (t && !/女優|主演|演員|演员/.test(t)) names = names.concat(__pxNames(t));
      }
    }
    // 兜底：ld+json 的 keywords（逗号分隔，混在里面的番号要剔除）
    if (!names.length) {
      var ld = ldJson(html);
      var kws = __pxNames(String(ld.keywords || ''));
      for (var ki = 0; ki < kws.length; ki++) {
        if (/^[A-Z]{2,}[A-Z0-9]*-?\d{2,}/i.test(kws[ki])) continue;
        names.push(kws[ki]);
      }
    }
    var items = [], seen = {};
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      if (seen[name]) continue;
      seen[name] = 1;
      var slug = __pxSlugOf(name);
      if (!slug || !__pxSlugRe.test(slug)) continue;
      items.push({ id: 'actress:' + slug, sourceId: slug, name: name, aliases: [], avatarUrl: '', worksCount: 0 });
    }
    cacheSet(ck, items);
    return { items: items };
  } catch (e) { return { items: [] }; }
}
function __pxActressWorks(actress, page, filter) {
  try {
    var name = '', slug = '';
    if (actress && typeof actress === 'object') {
      name = String(actress.name || '').trim();
      slug = String(actress.sourceId || '').trim();
    } else {
      slug = String(actress == null ? '' : actress).trim().replace(/^actress:/, '');
    }
    if (!name && slug) name = __pxDecodeSlug(slug);
    if (!name) return { items: [], hasMore: false, degraded: true, warning: '演员信息不足' };
    var n = Number(page) || 1;
    if (n < 1) n = 1;
    var kw = encodeURIComponent(name).replace(/%20/g, '+');
    var got = getPage('/zh/fc_search/all/' + kw + '/' + n + '.html', null, 3);
    var list = parseList(got.html, got.host);
    var items = [];
    for (var i = 0; i < list.length; i++) items.push(toDrama(list[i]));
    var sort = __pxSortAlias[String(filter == null ? '' : filter).trim().toLowerCase()] || '';
    if (sort === 'views') items.sort(function (a, b) { var x = String(a.sourceId), y = String(b.sourceId); return x > y ? -1 : (x < y ? 1 : 0); });
    else if (sort === 'release') items.sort(function (a, b) { var x = String(a.sourceId), y = String(b.sourceId); return x > y ? 1 : (x < y ? -1 : 0); });
    return { items: items, hasMore: list.length >= 12, degraded: true, warning: '按演员名搜索，结果可能包含无关条目' };
  } catch (e) { return { items: [], hasMore: false, degraded: true, warning: '暂不可用' }; }
}

// ===== 推荐刷剧（沉浸流）· 多分区轮转，避免刷来刷去那几部 =====
var __pxFeedLanes = ['chinese', 'censored', 'uncensored', 'amateurjav', 'dt', 'animation'];
function __pxValidRecommendation() { return true; }
function __pxRecommendations(genre, cursor, seen) {
  try {
    var exclude = {};
    if (seen && seen.length) for (var s = 0; s < seen.length; s++) exclude[String(seen[s])] = 1;
    var page = 1;
    if (cursor && typeof cursor === 'object' && !(cursor instanceof Array)) page = Number(cursor.page) || 1;
    else if (typeof cursor === 'number' && cursor > 0) page = Math.floor(cursor);
    if (page < 1) page = 1;
    var perLane = 3;
    var lane = Math.floor((page - 1) / perLane) % __pxFeedLanes.length;
    var cat = __pxFeedLanes[lane];
    var got = getPage(listPath(cat, ((page - 1) % perLane) + 1), null, 3);
    var list = parseList(got.html, got.host);
    var items = [];
    for (var i = 0; i < list.length; i++) {
      var d = toDrama(list[i]);
      if (!exclude[d.id] && !exclude[d.sourceId]) items.push(d);
    }
    return { items: items, cursor: { page: page + 1, lane: lane }, hasMore: true };
  } catch (e) { return { items: [], cursor: { page: 2, lane: 0 }, hasMore: false }; }
}

module.exports = {
  // 一律放行：认不出来的分类回落到中文字幕，宿主传 new/latest/空值也不会整页报错
  validCategory: function () { return true; },

  categories: function () { return CATEGORIES; },

  catalogPage: function (page, category) {
    var n = Number(page || 1);
    if (!(n >= 1)) n = 1;
    var cat = normCategory(category);
    var path = listPath(cat, n);
    var ck = 'cl:list:' + path;
    var cached = cacheGet(ck);
    if (cached && cached.length) {
      return { items: cached.map(toDrama), hasMore: cached.length >= 12 };
    }
    var got = getPage(path, null, 3);
    var items = parseList(got.html, got.host);
    if (items.length) cacheSet(ck, items);
    return {
      items: items.map(toDrama),
      hasMore: items.length >= 12,
      page: n,
      totalPage: maxPage(got.html)
    };
  },

  search: function (page, query) {
    var n = Number(page || 1);
    if (!(n >= 1)) n = 1;
    var q = String(query == null ? '' : query).trim();
    if (!q) return { items: [], hasMore: false };
    var kw = encodeURIComponent(q).replace(/%20/g, '+');
    var path = '/zh/fc_search/all/' + kw + '/' + n + '.html';
    var got = getPage(path, null, 3);
    var items = parseList(got.html, got.host);
    return {
      items: items.map(toDrama),
      hasMore: items.length >= 12,
      page: n,
      totalPage: maxPage(got.html)
    };
  },

  detail: function (sourceId) {
    var sid = String(sourceId == null ? '' : sourceId);
    var pre = srcId() + ':';
    if (sid.indexOf(pre) === 0) sid = sid.slice(pre.length);
    sid = sid.replace(/^\/+|\/+$/g, '').replace(/\.html$/, '');
    if (!sid) throw new Error('缺少影片标识');
    var got = getPage('/zh/' + sid + '.html', null, 3);
    var html = got.html;
    var base = got.host;
    var ld = ldJson(html);

    var title = stripNoiseBrackets(unesc(ld.name || ''));
    if (!title) {
      var h1 = html.match(/<h1[^>]*>([\s\S]{1,300}?)<\/h1>/i);
      title = stripNoiseBrackets(h1 ? unesc(h1[1]) : sid.split('/').pop().replace(/-/g, ' '));
    }
    var cover = absUrl(base, ld.thumbnailUrl || '');
    if (!cover) {
      var om = html.match(/<meta[^>]+property=['"]og:image['"][^>]+content=['"]([^'"]+)['"]/i);
      if (om) cover = absUrl(base, om[1]);
    }

    var code = '';
    var cm = html.match(/番號[:：][\s\S]{0,120}?([A-Z]{2,}[A-Z0-9]*-\d{2,})/i);
    if (cm) code = cm[1].toUpperCase();
    if (!code) {
      var km = String(ld.keywords || '').match(/([A-Z]{2,}[A-Z0-9]*-\d{2,})/i);
      if (km) code = km[1].toUpperCase();
    }

    var lines = parseLines(html);
    var pageUrl = base + '/zh/' + sid + '.html';

    var intro = [];
    var desc = stripNoiseTokens(unesc(ld.description || ''));
    // 站方 description 常是「番號,标题,女优」的拼串，标题重复就不必再贴一遍
    var dup = desc && title && desc.indexOf(title.slice(0, Math.min(14, title.length))) >= 0;
    if (desc && !dup) intro.push(desc);
    if (!intro.length) intro.push(title);
    var date = String(ld.uploadDate || '');
    if (date) intro.push('發行日期：' + date.slice(0, 10));
    var actress = cleanCastText(fieldAfter(html, '女優'));
    if (actress && actress.length < 40 && actress.indexOf('女優') < 0) intro.push('女優：' + actress);
    var maker = fieldAfter(html, '發行商');
    if (maker && maker.length < 40) intro.push('發行商：' + maker);
    var studio = fieldAfter(html, '製作商');
    if (studio && studio.length < 40) intro.push('製作商：' + studio);

    // 1080P / 720P 是同一片的不同画质，不是两集，所以只给一集「正片」，
    // 取流时自动选最高画质，最高那条解不出来会自动退回另一条。
    var chapters = [];
    if (lines.length) {
      chapters = [{
        id: chapterIdOf(sid, 'auto'),
        source: srcId(),
        title: '正片',
        name: '正片',
        currentEpisode: 1,
        episode: 1,
        videoUrl: sid + '|auto',
        referer: pageUrl,
        pageUrl: pageUrl
      }];
    } else {
      intro.unshift('这条暂时没取到播放信息，换一部或稍后再试。');
      chapters = [{
        id: chapterIdOf(sid, 'nosource'),
        source: srcId(),
        title: '正片',
        name: '正片',
        currentEpisode: 1,
        episode: 1,
        videoUrl: sid + '|nosource',
        referer: pageUrl,
        pageUrl: pageUrl
      }];
    }

    return {
      drama: {
        id: dramaIdOf(sid),
        source: srcId(),
        sourceId: sid,
        title: title,
        name: title,
        cover: cover,
        coverUrl: cover,
        intro: intro.join('\n'),
        desc: intro.join('\n'),
        remarks: code,
        channelName: '潮流AV',
        totalEpisode: chapters.length,
        episodeCount: chapters.length
      },
      chapters: chapters
    };
  },

  resolveMedia: function (task) {
    var sid = sourceIdOf(task);
    var wantKey = lineKeyOf(task);
    if (!sid) throw new Error('播放信息无效，请返回详情页重试');
    if (wantKey === 'nosource') throw new Error('这条没有可用片源，换一部试试');

    var got = getPage('/zh/' + sid + '.html', null, 3);
    var html = got.html;
    var base = got.host;
    var pageUrl = base + '/zh/' + sid + '.html';
    var lines = parseLines(html);
    if (!lines.length) throw new Error('这条没取到播放信息，换一部试试');

    // 指定的线路优先，解不出来就依次退其它线路（保证点开能播）
    var ordered = [];
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].key === wantKey) ordered.push(lines[i]);
    }
    for (var j = 0; j < lines.length; j++) {
      if (lines[j].key !== wantKey) ordered.push(lines[j]);
    }

    var consts = constsOf(html);
    var lastErr = '';
    for (var n = 0; n < 3; n++) {
      if (n > 0) {
        rotateHost();
        sleepMs(200);
        var again = getPage('/zh/' + sid + '.html', null, 2);
        html = again.html;
        base = again.host;
        pageUrl = base + '/zh/' + sid + '.html';
        lines = parseLines(html);
        consts = constsOf(html);
        ordered = lines;
      }
      for (var k = 0; k < ordered.length; k++) {
        var stream = tryPlay(base, ordered[k], consts, pageUrl);
        if (stream) {
          var media = {
            url: stream,
            referer: MEDIA_REFERER,
            quality: ordered[k].res || 1080,
            headers: {
              Referer: MEDIA_REFERER,
              'User-Agent': BROWSER_HEADERS['User-Agent']
            },
            credentials: {
              referer: MEDIA_REFERER,
              origin: MEDIA_REFERER.replace(/\/$/, ''),
              userAgent: BROWSER_HEADERS['User-Agent'],
              headers: {
                Referer: MEDIA_REFERER,
                'User-Agent': BROWSER_HEADERS['User-Agent']
              }
            }
          };
          try {
            if (host.prepareWebMedia) {
              var wrapped = host.prepareWebMedia(
                { url: stream, referer: MEDIA_REFERER, headers: media.headers },
                '潮流AV'
              );
              if (wrapped) return wrapped;
            }
          } catch (e) { /* 宿主没这接口就直接给直链 */ }
          return media;
        }
        lastErr = '第' + (k + 1) + '条线路没出流';
      }
    }
    throw new Error('播放地址没取到' + (lastErr ? '（' + lastErr + '）' : '') + '，换一部或稍后再试');
  },
  validRecommendation: __pxValidRecommendation,
  recommendations: __pxRecommendations,
  actresses: __pxActresses,
  actressWorks: __pxActressWorks
};
