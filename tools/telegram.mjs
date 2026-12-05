// Posts newly published articles AND each new daily news / weekly wrap edition to the 12Invest Telegram channel.
// Runs in the GitHub Action after the site is built and pushed. Needs the repo secret TELEGRAM_BOT_TOKEN;
// without it, it does nothing. Already-posted article ids are kept in data/telegram.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spaceAll } from "./pangu.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "tools/site.config.json"), "utf8"));
const CHAT = process.env.TELEGRAM_CHAT_ID || CFG.telegramChat;
if (!TOKEN || !CHAT) { console.log("Telegram: no bot token or chat set; skipping."); process.exit(0); }

if (process.env.TELEGRAM_TEST === "true"){ // manual check from GitHub → Actions → Build site → Run workflow
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: CHAT, text: "✅ 12Invest 网站已连接 Telegram 频道。新文章发布后会自动推送到这里。\n" + CFG.origin + CFG.base }) });
  const j = await r.json();
  console.log(j.ok ? "Telegram test: sent." : `Telegram test failed: ${j.description}`);
  process.exit(j.ok ? 0 : 1);
}

const stateFile = path.join(ROOT, "data/telegram.json");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { posted: [] };
const { posts } = spaceAll(JSON.parse(fs.readFileSync(path.join(ROOT, "posts.json"), "utf8")));
const IPOS = fs.existsSync(path.join(ROOT, "data/ipos.json")) ? JSON.parse(fs.readFileSync(path.join(ROOT, "data/ipos.json"), "utf8")).ipos : [];
state.news = state.news || [];
const newsFile = path.join(ROOT, "data/news.json");
const days = fs.existsSync(newsFile) ? (spaceAll(JSON.parse(fs.readFileSync(newsFile, "utf8"))).days || []) : [];
const todo = posts.filter(p => p.id && !state.posted.includes(p.id) && !p.noTelegram)
  .sort((a, b) => String(a.publishedAt).localeCompare(String(b.publishedAt)));
// only editions from the last 2 days, so an old edition is never blasted late
const recent = new Date(Date.now() + 8 * 3600e3 - 2 * 864e5).toISOString().slice(0, 10);
const newsTodo = days.filter(d => d.date && d.date >= recent && !state.news.includes(newsKey(d))).sort((a, b) => a.date.localeCompare(b.date));
function newsKey(d){ return (d.kind === "weekly" ? "weekly-" : "") + d.date; }
// Polls: one engagement poll after each article / news edition (keys kept in state.polls)
state.polls = state.polls || [];
const todayMY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const pollKey = (kind, id) => `${kind}:${id}`;
// articles published in the last 36 hours that have been (or are about to be) posted but have no poll yet
const fresh = p => Date.parse(p.publishedAt || 0) > Date.now() - 36 * 3600e3; // published within the last 36 hours
const postPollTodo = () => posts.filter(p => p.id && state.posted.includes(p.id) && !p.noTelegram && p.poll !== false && fresh(p) && !state.polls.includes(pollKey("post", p.id)));
// daily edition: only on its own day (a "today" poll is stale tomorrow); weekly: within a day of publishing
const newsPollOk = d => d.kind === "weekly" ? d.date >= new Date(Date.now() + 8 * 3600e3 - 864e5).toISOString().slice(0, 10) : d.date === todayMY;
const newsPollTodo = () => days.filter(d => d.date && state.news.includes(newsKey(d)) && newsPollOk(d) && d.poll !== false && !state.polls.includes(pollKey(d.kind === "weekly" ? "weekly" : "news", d.date)));
// Photo refresh: a post can set "tgPhotoRev": <n> to swap the photo of its existing Telegram message
// (same caption, no new message) once for each new value. Editing is idempotent, so a failed edit just retries next run.
state.photoRev = state.photoRev || {};
const photoTodo = posts.filter(p => p.tgPhotoRev && state.photoRev[p.id] !== p.tgPhotoRev && state.links && state.links[p.id]);
if (!todo.length && !newsTodo.length && !postPollTodo().length && !newsPollTodo().length && !photoTodo.length) { console.log("Telegram: nothing new."); process.exit(0); }

const esc = s => String(s ?? "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const url = id => CFG.origin + CFG.base + `p/${id}/`;

// Telegram post = summary caption + article URL + ticker hashtag.
// Summary: headline, short intro, key figures, highlights, watch points and key dates (from the article's glance data).
// A hand-written "telegram" field in posts.json replaces the generated summary. Photo captions max 1024 characters.
function summary(p){
  const g = p.glance || {};
  const parts = [`【${String(p.title).replace(/^【.*?】\s*/, "")}】`, p.excerpt || ""];
  if ((g.stats || []).length) parts.push("📊 " + g.stats.map(s => `${s.k} ${s.v}`).join("｜"));
  if ((g.pros || []).length) parts.push("✅ 亮点\n" + g.pros.map(x => "• " + x).join("\n"));
  if ((g.watch || []).length) parts.push("⚠️ 留意\n" + g.watch.map(x => "• " + x).join("\n"));
  if (g.timeline) parts.push("🗓 " + g.timeline);
  return parts.filter(Boolean).join("\n\n");
}
function caption(p){
  const tickerTag = p.ticker ? "#" + String(p.ticker).toUpperCase().replace(/[^A-Z0-9_]/g, "") : "";
  const tags = [tickerTag, "#12Invest"].filter(Boolean).join(" ");
  const ipo = (IPOS || []).find(i => i.ticker === p.ticker);
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const md = d => `${+d.slice(5, 7)}月${+d.slice(8, 10)}日`;
  const isIpo = p.ticker && (ipo || /IPO/i.test(String(p.category || "") + (p.tags || []).join(" ")));
  // referral link only while applications are open (or not yet open); closed IPOs just state the outcome
  const closed = ipo && ((ipo.close && today > ipo.close) || (ipo.listing && today >= ipo.listing));
  const prompt = !ipo || !ipo.close ? `📢 立即申购 ${p.ticker} IPO` : `📢 立即申购 ${ipo.name} IPO（${md(ipo.close)}下午5点截止）`;
  const ref = closed ? `\n📌 IPO 完毕 · ${ipo.listing ? `${md(ipo.listing)}挂牌` : "挂牌日待公布"}` : CFG.moomooReferral && isIpo ? `\n${prompt}：${CFG.moomooReferral}` : "";
  const link = `👉 阅读全文：${url(p.id)}${ref}`;
  let text = p.telegram ? String(p.telegram) : summary(p);
  const room = 1000 - [...link].length - [...tags].length - 4;
  if ([...text].length > room){ // drop whole lines from the end rather than cutting mid-sentence
    const lines = text.split("\n");
    while (lines.length > 1 && [...lines.join("\n")].length > room - 1) lines.pop();
    text = lines.join("\n").trimEnd() + "\n…";
  }
  return `${esc(text)}\n\n${link}\n\n${esc(tags)}`;
}
async function live(u){ // wait until GitHub Pages serves the new page (up to ~8 min)
  for (let i = 0; i < 48; i++){ try { const r = await fetch(u, { method: "HEAD" }); if (r.ok) return true; } catch {} await sleep(10000); }
  return false;
}
function newsCaption(d){
  const weekly = d.kind === "weekly", md = `${+d.date.slice(5, 7)}月${+d.date.slice(8, 10)}日`;
  const m = d.market || {};
  const head = `<b>${weekly ? "📅 12Invest 每周回顾" : "📰 每日马股速报"}｜${md}</b>\n${esc(d.title)}`;
  const mk = m.close ? `\n\n📈 ${esc(m.index || "FBM KLCI")}${m.date && m.date !== d.date ? `（${+m.date.slice(5, 7)}月${+m.date.slice(8, 10)}日收市）` : ""} ${esc(m.close)} ${esc(m.change || "")}` : "";
  const link = `\n\n👉 完整${weekly ? "回顾" : "速报"}：${CFG.origin + CFG.base}${weekly ? "weekly" : "news"}/${d.date}/`;
  const ref = CFG.moomooReferral && (d.items || []).some(it => it.tag === "IPO") ? `\n📢 申购马股新股：${CFG.moomooReferral}` : "";
  const tags = `\n\n${weekly ? "#每周回顾" : "#每日马股速报"} #12Invest`;
  const lines = (d.items || []).map(it => `• 【${esc(it.tag || "焦点")}】${esc(it.title)}`);
  const fixed = [...(head + mk + link + ref + tags).replace(/<[^>]+>/g, "")].length + 4;
  while (lines.length && fixed + [...lines.join("\n")].length > 1000) lines.pop();
  return `${head}${mk}\n\n${lines.join("\n")}${link}${ref}${tags}`;
}
// Poll wording. A post (or news edition) can set its own: "poll": {"question": "...", "options": ["...", "..."]}, or "poll": false to skip.
// Same company within 3 days: never ask the same thing again. If another post on this ticker got a poll in the last
// 3 days, any question already asked (hand-written or generated) is swapped for the next unused angle from the bank.
// a question's "angle", so a reworded repeat (认购 vs 申购, same company) still counts as the same question
const ANGLES = [["apply", /(认购|申购|申请).*吗/], ["size", /多少股/], ["factor", /看重|最在意|关键/], ["plan", /抽中.*(打算|怎么)/], ["ballot", /抽中了吗/],
  ["debut", /首日/], ["buyafter", /上市后.*买/], ["action", /怎么做|会怎么/], ["valuation", /估值/], ["view", /看法|怎么看/]];
const normQ = q => { const t = String(q || ""); const m = ANGLES.find(([, re]) => re.test(t)); return m ? m[0] : t.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase(); };
function pollBank(p, name){
  const ipo = (IPOS || []).find(i => i.ticker === p.ticker);
  const isIpo = ipo || /IPO/i.test(String(p.category || "") + (p.tags || []).join(" "));
  if (isIpo && !(ipo && ipo.listing && todayMY >= ipo.listing)){
    const closed = ipo && ipo.close && todayMY > ipo.close;
    if (!closed) return [
      { question: `📊 投票：你会申购 ${name} 吗？`, options: ["会，已申购或准备申购 ✅", "观望，上市后再看 👀", "不会，这只没兴趣 🙅"] },
      { question: `📊 投票：${name} 这次 IPO，你最看重哪一点？`, options: ["业务增长 📈", "估值 💰", "股息 🎁", "品牌和规模 🏷️"] },
      { question: `📊 投票：如果抽中 ${name}，你打算怎么做？`, options: ["上市首日就卖 ⚡", "持有一段时间 ⏳", "长期持有收息 💰", "还没想好 🤔"] },
      { question: `📊 投票：你觉得 ${name} 上市首日会？`, options: ["上涨 📈", "持平 ➖", "下跌 📉"] },
      { question: `📊 投票：这次 ${name} IPO，你打算申购多少股？`, options: ["5,000 股以下 🪙", "5,000 至 20,000 股 💵", "20,000 股以上 💰", "不申购 🙅"] }];
    return [
      { question: `📊 投票：你觉得 ${name} 上市首日会？`, options: ["上涨 📈", "持平 ➖", "下跌 📉"] },
      { question: `📊 投票：这次 ${name} 你抽中了吗？`, options: ["抽中了 🎉", "没抽中 😢", "没有申购 🙅"] },
      { question: `📊 投票：${name} 上市后，你会在市场买入吗？`, options: ["会，开盘就买 🚀", "等回调再买 👀", "不会 🙅"] }];
  }
  return [
    { question: `📊 投票：看完这篇，你对 ${name} 的看法是？`, options: ["看好 📈", "中立 ➖", "不看好 📉"] },
    { question: `📊 投票：现在的 ${name}，你会怎么做？`, options: ["买入 🛒", "继续持有 🤝", "卖出 💸", "观望 👀"] },
    { question: `📊 投票：你觉得 ${name} 现在的估值？`, options: ["偏低 💎", "合理 ⚖️", "偏高 🎈"] },
    { question: `📊 投票：用一个词形容 ${name}，你会选？`, options: ["稳 🧱", "成长 🌱", "便宜 💎", "刺激 🎢"] },
    { question: `📊 投票：${name} 下一份季度业绩，你预计会？`, options: ["更好 📈", "差不多 ➖", "更差 📉", "不追踪 🤷"] },
    { question: `📊 投票：你手上有 ${name} 吗？`, options: ["有，继续拿 🤝", "以前有，已卖 👋", "没有，在观察 👀", "没兴趣 🙅"] }];
}
function basePoll(p, name){
  if (p.poll && p.poll.question) return p.poll;
  return pollBank(p, name)[0];
}
function postPoll(p){
  const ipo = (IPOS || []).find(i => i.ticker === p.ticker);
  const name = (ipo && ipo.name) || p.ticker || String(p.title).replace(/^【.*?】\s*/, "").slice(0, 30);
  const q = basePoll(p, name);
  if (!p.ticker) return q;
  const at = Date.parse(p.publishedAt || 0) || Date.now();
  const used = new Set(posts.filter(o => o.id !== p.id && o.ticker === p.ticker && state.polls.includes(pollKey("post", o.id))
      && Math.abs(at - (Date.parse(o.publishedAt || 0) || 0)) <= 3 * 864e5)
    .map(o => normQ((state.pollQ && state.pollQ[pollKey("post", o.id)]) || basePoll(o, name).question)));
  if (!used.size || !used.has(normQ(q.question))) return q;
  return pollBank(p, name).find(b => !used.has(normQ(b.question))) || q;
}
// News / weekly polls: never the same question twice in a row. The edition can carry its own "poll" (written by the
// daily job around that day's biggest story); if it repeats a recent one, or is missing, a rotating bank is used instead,
// skipping every question asked in the last 7 news/weekly polls (numbers ignored, so "昨收 1,582 点" and "昨收 1,596 点" count as one).
const cut = (s, n = 34) => { const a = [...String(s || "").replace(/<[^>]+>/g, "").trim()]; return a.length > n ? a.slice(0, n - 1).join("") + "…" : a.join(""); };
const num = s => { const m = String(s || "").replace(/,/g, "").match(/-?\d+(\.\d+)?/); return m ? Number(m[0]) : NaN; };
const fmt = n => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
function recentNewsQ(){
  const q = state.pollQ || {};
  return Object.keys(q).filter(k => /^(news|weekly):/.test(k)).sort((a, b) => b.split(":")[1].localeCompare(a.split(":")[1])).slice(0, 7).map(k => q[k]);
}
function newsBank(d){
  const weekly = d.kind === "weekly";
  const close = num(d.market && d.market.close);
  const items = (d.items || []).map(it => it.title).filter(Boolean);
  const pickN = items.slice(0, 4).map((t, i) => `${["🥇", "🥈", "🥉", "🏅"][i]} ${cut(t)}`);
  const band = w => { const lo = Math.floor((close - w) / 5) * 5, hi = Math.ceil((close + w) / 5) * 5;
    return [`${fmt(lo)} 点以下 📉`, `${fmt(lo)}–${fmt(hi)} 点 ➖`, `${fmt(hi)} 点以上 📈`]; };
  const b = [];
  if (weekly){
    if (close) b.push({ id: "w-band", question: `📊 投票：本周 KLCI 收 ${fmt(close)} 点。下周五收盘，你猜会落在哪里？`, options: band(15) });
    if (pickN.length >= 2) b.push({ id: "w-story", question: "📊 投票：这一周，哪一则新闻最让你在意？", options: pickN });
    b.push({ id: "w-pnl", question: "📊 投票：这一周你的户口是什么颜色？", options: ["一片绿，赚到笑 😎", "红绿各半，打平 😐", "一片红，不敢看 🙈", "空仓，看戏中 🍿"] });
    b.push({ id: "w-homework", question: "📊 投票：这个周末，你会做哪种投资功课？", options: ["研究新 IPO 📑", "看季度业绩 📊", "检查自己的组合 🔍", "什么都不做，好好休息 🛌"] });
    b.push({ id: "w-sector", question: "📊 投票：下周你最想留意哪个板块？", options: ["科技和半导体 💻", "建筑和数据中心 🏗️", "银行 🏦", "消费和零售 🛒", "能源和公用 ⚡"] });
    b.push({ id: "w-cash", question: "📊 投票：现在你手上的现金比例大概是？", options: ["几乎全仓 🔥", "三成左右现金 💵", "一半一半 ⚖️", "大部分是现金 🏦"] });
    return b;
  }
  if (pickN.length >= 2) b.push({ id: "d-story", question: "📊 投票：今天这几则新闻，哪一则最影响你的操作？", options: pickN });
  if (close) b.push({ id: "d-band", question: `📊 投票：KLCI 昨收 ${fmt(close)} 点。今天收盘，你猜会是？`, options: band(5) });
  b.push({ id: "d-open", question: "📊 投票：今天开市，你会怎么做？", options: ["趁低吸 🛒", "追强势股 🚀", "按兵不动 🧘", "先喝杯咖啡再说 ☕"] });
  b.push({ id: "d-sector", question: "📊 投票：今天你最想盯哪个板块？", options: ["科技和半导体 💻", "建筑和数据中心 🏗️", "银行 🏦", "消费和零售 🛒", "IPO 新股 🆕"] });
  b.push({ id: "d-position", question: "📊 投票：你现在的仓位大概几成？", options: ["满仓 🔥", "七成左右 💪", "一半 ⚖️", "三成以下 🧊", "空仓 💵"] });
  b.push({ id: "d-mood", question: "📊 投票：用一个表情形容你最近的马股户口？", options: ["😎 赚到笑", "😐 不上不下", "😭 亏到哭", "🙈 不敢打开"] });
  b.push({ id: "d-hold", question: "📊 投票：你一只股通常持有多久？", options: ["当天进出 ⚡", "几个星期 📅", "几个月 🗓️", "一年以上 🌳"] });
  b.push({ id: "d-ipo", question: "📊 投票：今年到现在，你申购了几次 IPO？", options: ["0 次 🙅", "1 至 3 次 🎯", "4 至 10 次 📑", "每只都申购 🎰"] });
  b.push({ id: "d-pick", question: "📊 投票：选股时，你最先看什么？", options: ["盈利增长 📈", "股息 🎁", "估值 💰", "新闻和题材 📰", "图表走势 📉"] });
  b.push({ id: "d-foreign", question: "📊 投票：外资最近的动向，你怎么解读？", options: ["外资回流，好兆头 🌏", "还在撤，要小心 ⚠️", "我不太看外资 🤷"] });
  return b;
}
const nq = q => String(q || "").replace(/📊\s*投票：/, "").replace(/[^\p{L}]/gu, "");
function newsPoll(d){
  const used = new Set(recentNewsQ().map(nq));
  if (d.poll && d.poll.question && !used.has(nq(d.poll.question))) return d.poll;
  const bank = newsBank(d);
  // rotate by date so consecutive days start from different angles, then skip anything asked recently
  const seed = [...d.date].reduce((s, c) => s + c.charCodeAt(0), 0);
  for (let i = 0; i < bank.length; i++){
    const q = bank[(seed + i) % bank.length];
    if (!used.has(nq(q.question))) return q;
  }
  return bank[seed % bank.length];
}
async function sendPoll(q, key){
  // channel polls are always anonymous; Telegram limits: question ≤300 chars, 2–10 options of ≤100 chars
  const body = { chat_id: CHAT, question: [...String(q.question)].slice(0, 300).join(""), is_anonymous: true,
    options: q.options.slice(0, 10).map(o => ({ text: [...String(o)].slice(0, 100).join("") })) };
  let r, j;
  try { r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPoll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) }); }
  catch (e) { j = { ok: false, unsure: true, description: `network error: ${e.message}` }; }
  if (r) { try { j = await r.json(); } catch { j = { ok: false, error_code: r.status, description: `HTTP ${r.status}` }; } }
  if (!j.ok && (j.unsure || (j.error_code || r.status) >= 500)) markUnsure(`poll ${key}`, j); // may be posted: never resend
  else if (!j.ok) { console.error(`Telegram: poll failed for ${key}: ${j.description}`); process.exitCode = 1; return; }
  state.polls.push(key);
  state.pollQ = state.pollQ || {}; state.pollQ[key] = body.question; // remembered so later posts on the same company ask something new
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 1) + "\n");
  console.log(`Telegram: poll sent for ${key}`);
  await sleep(2000);
}
// One Telegram call. Result: { ok, unsure, description }.
// "unsure" = Telegram may have posted it anyway: a network error / timeout, or a 5xx such as "Gateway Timeout"
// (on 7 Nov the LGMS photo was delivered every time Telegram answered 504, so retrying made 4 copies).
// Unsure results are NEVER retried; the item is treated as posted. Only definite rejections (4xx) try the next option.
async function send(photo, text){
  for (let attempt = 0; attempt < 3; attempt++){
    const fd = new FormData();
    fd.append("chat_id", CHAT); fd.append("parse_mode", "HTML");
    let method = "sendMessage";
    if (photo && /\.mp4$/i.test(photo)) { // a post's own video (posts.json "video"), sent as a streamable Telegram video
      method = "sendVideo"; fd.append("caption", text); fd.append("supports_streaming", "true");
      fd.append("video", new Blob([fs.readFileSync(photo)], { type: "video/mp4" }), path.basename(photo));
    }
    else if (photo) { method = "sendPhoto"; fd.append("caption", text); fd.append("photo", new Blob([fs.readFileSync(photo)], { type: "image/jpeg" }), path.basename(photo)); }
    else fd.append("text", text);
    let r, j;
    try { r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: "POST", body: fd, signal: AbortSignal.timeout(150000) }); }
    catch (e) { return { ok: false, unsure: true, description: `network error: ${e.message}` }; }
    try { j = await r.json(); } catch { j = { ok: false, error_code: r.status, description: `HTTP ${r.status}` }; }
    if (j.ok) return { ok: true, id: j.result && j.result.message_id };
    const code = j.error_code || r.status;
    if (code === 429) { // rate limited: definitely not posted, wait and try the same thing again
      const wait = ((j.parameters && j.parameters.retry_after) || 10) + 1;
      console.log(`Telegram: rate limited; waiting ${wait}s`); await sleep(wait * 1000); continue;
    }
    return { ok: false, unsure: code >= 500, description: `${method}${photo ? " " + path.basename(photo) : ""}: ${j.description || "HTTP " + r.status}` };
  }
  return { ok: false, unsure: false, description: "rate limited 3 times" };
}
function markUnsure(what, j){ // Telegram may have posted it: do not post it again
  console.log(`::warning::Telegram: ${what} - ${j.description}. It may have been posted anyway, so it is marked as posted and NOT retried. Check the channel and post it by hand if it is missing.`);
}
for (const d of newsTodo){
  const u = `${CFG.origin + CFG.base}${d.kind === "weekly" ? "weekly" : "news"}/${d.date}/`;
  if (!(await live(u))) { console.log(`Telegram: news ${d.date} not live yet; will retry next run.`); continue; }
  const og = path.join(ROOT, "og", `${d.kind === "weekly" ? "weekly" : "news"}-${d.date}.jpg`);
  let j = await send(fs.existsSync(og) ? og : null, newsCaption(d));
  if (!j.ok && !j.unsure && fs.existsSync(og)) { console.error(`Telegram: ${j.description} for news ${d.date}; trying text only`); await sleep(5000); j = await send(null, newsCaption(d)); }
  if (!j.ok && !j.unsure) { console.error(`Telegram: failed for news ${d.date}: ${j.description}`); process.exitCode = 1; continue; }
  if (j.unsure) markUnsure(`news ${d.date}`, j);
  state.news.push(newsKey(d));
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 1) + "\n");
  console.log(`Telegram: ${j.ok ? "posted" : "marked as posted"} news ${newsKey(d)}`);
  await sleep(3000);
  if (newsPollOk(d) && d.poll !== false) await sendPoll(newsPoll(d), pollKey(d.kind === "weekly" ? "weekly" : "news", d.date));
}
for (const p of todo){
  if (!(await live(url(p.id)))) { console.log(`Telegram: ${p.id} not live yet; will retry next run.`); continue; }
  // Share image, then cover, then text only, but ONLY after a definite rejection (e.g. a bad photo). See send().
  const photos = ["og", "img"].map(d => path.join(ROOT, d === "og" ? `og/${p.id}.jpg` : String(p.cover || ""))).filter(f => f && fs.existsSync(f) && fs.statSync(f).isFile());
  // a post with its own video (under 50 MB, the bot upload limit) goes out as that video first
  const vid = /^media\/[A-Za-z0-9._-]+\.mp4$/.test(String(p.video || "")) ? path.join(ROOT, p.video) : "";
  if (vid && fs.existsSync(vid) && fs.statSync(vid).size < 50e6) photos.unshift(vid);
  let j = { ok: false, description: "not sent" };
  for (const photo of [...photos, null]){
    j = await send(photo, caption(p));
    if (j.ok || j.unsure) break;
    console.error(`Telegram: ${j.description} failed for ${p.id}; trying next option`);
    await sleep(5000);
  }
  if (!j.ok && !j.unsure) { console.error(`Telegram: failed for ${p.id}: ${j.description}`); process.exitCode = 1; continue; }
  if (j.unsure) markUnsure(p.id, j);
  state.posted.push(p.id);
  // keep the public message link so each post's Telegram URL can go in the client link compilation
  if (j.ok && j.id && /^@/.test(String(CHAT))) { state.links = state.links || {}; state.links[p.id] = `https://t.me/${String(CHAT).slice(1)}/${j.id}`; console.log(`Telegram link: ${state.links[p.id]}`); }
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 1) + "\n");
  console.log(`Telegram: ${j.ok ? "posted" : "marked as posted"} ${p.id}`);
  await sleep(3000);
  if (p.poll !== false && fresh(p)) await sendPoll(postPoll(p), pollKey("post", p.id));
}
for (const p of photoTodo){
  const og = path.join(ROOT, "og", `${p.id}.jpg`);
  if (!fs.existsSync(og)) { console.log(`Telegram: no share image for ${p.id}; photo not refreshed`); continue; }
  const fd = new FormData();
  fd.append("chat_id", CHAT); fd.append("message_id", String(state.links[p.id]).split("/").pop());
  fd.append("media", JSON.stringify({ type: "photo", media: "attach://photo", caption: caption(p), parse_mode: "HTML" }));
  fd.append("photo", new Blob([fs.readFileSync(og)], { type: "image/jpeg" }), `${p.id}.jpg`);
  let j;
  try { const r = await fetch(`https://api.telegram.org/bot${TOKEN}/editMessageMedia`, { method: "POST", body: fd, signal: AbortSignal.timeout(150000) }); j = await r.json(); }
  catch (e) { j = { ok: false, description: e.message }; }
  if (j.ok || /not modified/i.test(j.description || "")) {
    state.photoRev[p.id] = p.tgPhotoRev; fs.writeFileSync(stateFile, JSON.stringify(state, null, 1) + "\n");
    console.log(`Telegram: photo refreshed for ${p.id}`);
  } else console.log(`::warning::Telegram: photo refresh failed for ${p.id}: ${j.description}; will retry next run.`);
  await sleep(3000);
}
// catch-up: polls for items posted earlier that have no poll yet (e.g. a failed poll, or posted before polls existed)
for (const d of newsPollTodo()) await sendPoll(newsPoll(d), pollKey(d.kind === "weekly" ? "weekly" : "news", d.date));
for (const p of postPollTodo()) await sendPoll(postPoll(p), pollKey("post", p.id));
