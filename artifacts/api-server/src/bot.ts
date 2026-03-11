// ── Whale Monitor Bot — Webhook Mode ─────────────────────────────────────
// Runs inside the Express API server to avoid polling conflicts.
// Telegram sends updates to POST /api/telegram.

import cron from "node-cron";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
const DOMAIN = (process.env.REPLIT_DOMAINS ?? "").split(",")[0]?.trim() ?? "";

// ── State ──────────────────────────────────────────────────────────────────
export let botMode: "real" | "simulated" | "unknown" = "unknown";
export let lastQueryResult: Record<string, unknown> | null = null;
export let lastQueryTime: Date | null = null;
export const subscribers = new Set<number>();
let priceHistory: number[] = [];

// ── Helpers ────────────────────────────────────────────────────────────────
function turkeyTime() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Istanbul" }));
}
function formatTurkeyTime(d: Date) {
  return d.toLocaleString("tr-TR", {
    timeZone: "Europe/Istanbul",
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
}
function rand(min: number, max: number) { return Math.random() * (max - min) + min; }
function randInt(min: number, max: number) { return Math.floor(rand(min, max)); }
function esc(t: unknown) {
  return String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function b(t: unknown) { return `<b>${esc(t)}</b>`; }
function code(t: unknown) { return `<code>${esc(t)}</code>`; }

// ── Keyboard layouts ───────────────────────────────────────────────────────
const MAIN_KEYBOARD = {
  keyboard: [
    [{ text: "💹 Fiyatlar" }, { text: "📈 BİST Hisseleri" }],
    [{ text: "🐳 Balina Alert" }, { text: "🔬 Teknik Analiz" }],
    [{ text: "🔔 Abone Ol" }, { text: "🔕 Aboneliği İptal" }],
    [{ text: "🧪 Test Alert" }, { text: "ℹ️ Bot Durumu" }],
  ],
  resize_keyboard: true,
  persistent: true,
};

type InlineButton = { text: string; callback_data: string };
type InlineRow = InlineButton[];

function inlineKbd(...rows: InlineRow[]) {
  return { inline_keyboard: rows };
}

const KB_PRICES_EXTRA = inlineKbd(
  [{ text: "🔄 Yenile", callback_data: "cmd_prices" }, { text: "📈 BİST", callback_data: "cmd_bist" }],
  [{ text: "🔬 Teknik Analiz", callback_data: "cmd_ta" }, { text: "🐳 Balina Alert", callback_data: "cmd_whale" }]
);

const KB_BIST_EXTRA = inlineKbd(
  [{ text: "🔄 Yenile", callback_data: "cmd_bist" }, { text: "💹 Kripto", callback_data: "cmd_prices" }],
  [{ text: "🔬 Teknik Analiz", callback_data: "cmd_ta" }]
);

const KB_WHALE_EXTRA = inlineKbd(
  [{ text: "🔔 Abone Ol", callback_data: "cmd_subscribe" }, { text: "💹 Fiyatlar", callback_data: "cmd_prices" }],
  [{ text: "🧪 Tekrar Test", callback_data: "cmd_test_whale" }, { text: "🔬 TA", callback_data: "cmd_ta" }]
);

const KB_TA_EXTRA = inlineKbd(
  [{ text: "🔄 Yenile", callback_data: "cmd_ta" }, { text: "💹 Fiyatlar", callback_data: "cmd_prices" }],
  [{ text: "🐳 Balina Alert", callback_data: "cmd_whale" }]
);

const KB_STATUS_EXTRA = inlineKbd(
  [{ text: "💹 Fiyatlar", callback_data: "cmd_prices" }, { text: "🐳 Balina", callback_data: "cmd_whale" }],
  [{ text: "🔄 Yenile", callback_data: "cmd_status" }]
);

// ── Telegram API helpers ───────────────────────────────────────────────────
async function tgCall(method: string, body: Record<string, unknown>) {
  if (!TOKEN) return;
  try {
    await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
  } catch (e: unknown) {
    console.error(`tgCall ${method} failed:`, (e as Error).message);
  }
}

async function sendMsg(chatId: number, text: string, replyMarkup?: unknown) {
  const body: Record<string, unknown> = { chat_id: chatId, text, parse_mode: "HTML" };
  if (replyMarkup) body["reply_markup"] = replyMarkup;
  await tgCall("sendMessage", body);
}

async function answerCallback(callbackQueryId: string) {
  await tgCall("answerCallbackQuery", { callback_query_id: callbackQueryId });
}

// ── Register Telegram Webhook ──────────────────────────────────────────────
export async function registerWebhook() {
  if (!TOKEN || !DOMAIN) {
    console.warn("⚠️ TELEGRAM_BOT_TOKEN veya REPLIT_DOMAINS eksik — webhook kurulamıyor.");
    return;
  }
  const webhookUrl = `https://${DOMAIN}/api/telegram`;
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: webhookUrl, drop_pending_updates: true }),
      signal: AbortSignal.timeout(8000),
    });
    const d = (await r.json()) as { ok: boolean; description?: string };
    if (d.ok) console.log(`✅ Telegram webhook kuruldu: ${webhookUrl}`);
    else console.error("❌ Webhook kurulamadı:", d.description);
  } catch (e: unknown) {
    console.error("Webhook kayıt hatası:", (e as Error).message);
  }
}

// ── Price fetching ─────────────────────────────────────────────────────────
interface PriceData { price: number; change24h: number; simulated?: boolean; currency?: string }

async function fetchBinancePrices(): Promise<Record<string, PriceData> | null> {
  try {
    const r = await fetch(
      'https://api.binance.com/api/v3/ticker/24hr?symbols=["BTCUSDT","ETHUSDT","BNBUSDT"]',
      { signal: AbortSignal.timeout(6000) }
    );
    if (!r.ok) throw new Error("Binance HTTP " + r.status);
    const data = (await r.json()) as Array<{ symbol: string; lastPrice: string; priceChangePercent: string }>;
    const result: Record<string, PriceData> = {};
    for (const item of data) {
      result[item.symbol.replace("USDT", "")] = {
        price: parseFloat(item.lastPrice),
        change24h: parseFloat(item.priceChangePercent),
      };
    }
    return result;
  } catch (e: unknown) {
    console.log("Binance failed:", (e as Error).message);
    return null;
  }
}

function simulateCryptoPrices(): Record<string, PriceData> {
  const base: Record<string, number> = { BTC: 67500, ETH: 3500, BNB: 580 };
  const result: Record<string, PriceData> = {};
  for (const [sym, price] of Object.entries(base)) {
    const change = rand(-3, 3);
    result[sym] = { price: price * (1 + change / 100), change24h: change };
  }
  return result;
}

async function fetchBistPrices(): Promise<Record<string, PriceData>> {
  const tickers = ["THYAO.IS", "SISE.IS", "GARAN.IS", "AKBNK.IS", "EREGL.IS", "KRDMD.IS"];
  const bases: Record<string, number> = { THYAO: 380, SISE: 85, GARAN: 105, AKBNK: 55, EREGL: 40, KRDMD: 28 };
  const results: Record<string, PriceData> = {};
  for (const ticker of tickers) {
    const symbol = ticker.replace(".IS", "");
    try {
      const r = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1d&range=2d`,
        { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(6000) }
      );
      if (!r.ok) throw new Error("Yahoo HTTP " + r.status);
      const json = (await r.json()) as { chart?: { result?: Array<{ meta?: { regularMarketPrice?: number; chartPreviousClose?: number } }> } };
      const meta = json?.chart?.result?.[0]?.meta;
      if (!meta?.regularMarketPrice) throw new Error("No price");
      const price = meta.regularMarketPrice;
      const prev = meta.chartPreviousClose ?? price;
      results[symbol] = { price, change24h: ((price - prev) / prev) * 100, currency: "TRY", simulated: false };
    } catch {
      const base = bases[symbol] ?? 100;
      const change = rand(-4, 4);
      results[symbol] = { price: base * (1 + change / 100), change24h: change, currency: "TRY", simulated: true };
    }
  }
  return results;
}

// ── Technical Analysis ─────────────────────────────────────────────────────
function calcRSI(prices: number[], period = 14): number | null {
  if (prices.length < period + 1) return null;
  const closes = prices.slice(-period - 1);
  let gains = 0, losses = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gains += d; else losses += Math.abs(d);
  }
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + gains / period / avgLoss);
}
function calcMA(prices: number[], period: number): number | null {
  if (prices.length < period) return null;
  return prices.slice(-period).reduce((a, b_) => a + b_, 0) / period;
}
function getTA(currentPrice: number) {
  priceHistory.push(currentPrice);
  if (priceHistory.length > 50) priceHistory = priceHistory.slice(-50);
  while (priceHistory.length < 20) priceHistory.unshift((priceHistory[0] ?? currentPrice) * (1 + rand(-0.02, 0.02)));
  const rsi = calcRSI(priceHistory);
  const ma7 = calcMA(priceHistory, 7);
  const ma25 = calcMA(priceHistory, 25);
  const rsiComment = rsi === null ? "RSI hesaplanamadı"
    : rsi > 70 ? `🔴 Overbought (RSI: ${rsi.toFixed(1)})`
    : rsi < 30 ? `🟢 Oversold (RSI: ${rsi.toFixed(1)})`
    : `🟡 Neutral (RSI: ${rsi.toFixed(1)})`;
  const maComment = !ma7 || !ma25 ? "MA hesaplanamadı"
    : ma7 > ma25 ? "📈 Bullish Crossover (MA7 &gt; MA25)" : "📉 Bearish Crossover (MA7 &lt; MA25)";
  return { rsi, ma7, ma25, rsiComment, maComment };
}

// ── Whale transfer ─────────────────────────────────────────────────────────
function generateWhale(forceSize = false) {
  const coin = Math.random() > 0.5 ? "BTC" : "ETH";
  const amount = forceSize
    ? (coin === "BTC" ? randInt(3000, 5000) : randInt(30000, 50000))
    : (coin === "BTC" ? randInt(500, 5000) : randInt(5000, 50000));
  const sources = ["Unknown Wallet", "Kraken", "Coinbase Pro", "Cold Storage", "Mining Pool"];
  const dests = ["Binance", "OKX", "Bybit", "Kraken", "Unknown Wallet", "Cold Storage"];
  const from = sources[randInt(0, sources.length)]!;
  let to = dests[randInt(0, dests.length)]!;
  while (to === from) to = dests[randInt(0, dests.length)]!;
  const prices: Record<string, number> = { BTC: 67500, ETH: 3500 };
  const usdValue = amount * (prices[coin] ?? 0) * (1 + rand(-0.02, 0.02));
  const toExchange = ["Binance", "OKX", "Bybit", "Kraken"].includes(to);
  return { coin, amount, from, to, usdValue, toExchange, sentiment: toExchange ? "BEARISH" : "BULLISH" };
}

// ── Formatters ─────────────────────────────────────────────────────────────
function fmtWhale(t: ReturnType<typeof generateWhale>, prices: Record<string, PriceData>) {
  const usdM = (t.usdValue / 1_000_000).toFixed(1);
  const emoji = t.sentiment === "BULLISH" ? "🟢" : "🔴";
  const action = t.toExchange ? "🏦 Borsaya Giriş → BEARISH SATIM!" : "💎 Soğuk Cüzdana → BULLISH HODL!";
  let msg = `🐳 ${b("BALİNA SİNYALİ!")} ${emoji}\n━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `💰 ${b(`${t.amount.toLocaleString()} ${t.coin}`)} (~$${usdM}M)\n`;
  msg += `📤 Kimden: ${code(t.from)}\n📥 Kime: ${code(t.to)}\n`;
  msg += `${emoji} Sentiment: ${b(t.sentiment)}\n⚡ ${action}\n`;
  msg += `⚠️ ${b("[SİMÜLE ALERT - Demo Modu]")}\n━━━━━━━━━━━━━━━━━━━━\n`;
  for (const [sym, d] of Object.entries(prices)) {
    const arr = d.change24h >= 0 ? "🟢" : "🔴";
    msg += `📊 ${b(sym)}: $${d.price.toLocaleString("en-US", { maximumFractionDigits: 0 })} ${arr} ${d.change24h >= 0 ? "+" : ""}${d.change24h.toFixed(2)}%\n`;
  }
  msg += `\n🕐 ${formatTurkeyTime(turkeyTime())} (TR Saati)`;
  return msg;
}

function fmtCrypto(prices: Record<string, PriceData>, note = "") {
  let msg = `💹 ${b("KRİPTO FİYATLARI")}\n━━━━━━━━━━━━━━━━━━━━\n`;
  for (const [sym, d] of Object.entries(prices)) {
    const arr = d.change24h >= 0 ? "🟢" : "🔴";
    msg += `${arr} ${b(sym)}: $${d.price.toLocaleString("en-US", { maximumFractionDigits: 2 })} (${d.change24h >= 0 ? "+" : ""}${d.change24h.toFixed(2)}%)\n`;
  }
  if (note) msg += `\n${note}`;
  msg += `\n🕐 ${formatTurkeyTime(turkeyTime())} (TR Saati)`;
  return msg;
}

function fmtBist(data: Record<string, PriceData>) {
  let msg = `📈 ${b("BİST HİSSELERİ")}\n━━━━━━━━━━━━━━━━━━━━\n`;
  for (const [sym, d] of Object.entries(data)) {
    const arr = d.change24h >= 0 ? "🟢" : "🔴";
    msg += `${arr} ${b(sym)}: ₺${d.price.toFixed(2)} (${d.change24h >= 0 ? "+" : ""}${d.change24h.toFixed(2)}%)${d.simulated ? " ⚠️sim" : ""}\n`;
  }
  msg += `\n🕐 ${formatTurkeyTime(turkeyTime())} (TR Saati)`;
  return msg;
}

function fmtTA(btcPrice: number) {
  const ta = getTA(btcPrice);
  let msg = `🔬 ${b("BTC TEKNİK ANALİZ")}\n━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `💵 BTC: $${btcPrice.toLocaleString("en-US", { maximumFractionDigits: 0 })}\n`;
  msg += `📊 ${ta.rsiComment}\n📈 ${ta.maComment}\n━━━━━━━━━━━━━━━━━━━━\n`;
  if (ta.rsi !== null && ta.rsi > 70) msg += `⚠️ Dikkat: Aşırı Alım Bölgesi!\n`;
  if (ta.rsi !== null && ta.rsi < 30) msg += `✅ Fırsat: Aşırı Satım Bölgesi!\n`;
  msg += `🕐 ${formatTurkeyTime(turkeyTime())} (TR Saati)`;
  return msg;
}

// ── Periodic check ─────────────────────────────────────────────────────────
async function performCheck() {
  let prices = await fetchBinancePrices();
  if (!prices) { prices = simulateCryptoPrices(); botMode = "simulated"; }
  else botMode = "real";
  const bist = await fetchBistPrices();
  const whale = Math.random() < 0.4 ? generateWhale() : null;
  lastQueryResult = { prices, bist, whale };
  lastQueryTime = new Date();
  if (subscribers.size > 0 && whale) {
    const msg = fmtWhale(whale, prices);
    for (const id of subscribers) await sendMsg(id, msg, KB_WHALE_EXTRA);
  }
  console.log(`[${formatTurkeyTime(turkeyTime())}] Kontrol. Mod: ${botMode}, Abone: ${subscribers.size}, Alert: ${whale ? "EVET" : "hayır"}`);
}

async function sendMorningReport() {
  if (subscribers.size === 0) return;
  let prices = await fetchBinancePrices();
  if (!prices) prices = simulateCryptoPrices();
  const bist = await fetchBistPrices();
  const all = [
    ...Object.entries(prices).map(([k, v]) => ({ name: k, change: v.change24h, type: "Kripto" })),
    ...Object.entries(bist).map(([k, v]) => ({ name: k, change: v.change24h, type: "BİST" })),
  ].sort((a, c) => c.change - a.change);
  let msg = `☀️ ${b("GÜNLÜK SABAH RAPORU")}\n━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `📅 ${formatTurkeyTime(turkeyTime())} (TR)\n\n`;
  msg += `🏆 ${b("EN ÇOK YÜKSELEN:")}\n`;
  for (const a of all.slice(0, 3)) msg += `🟢 ${a.name} (${a.change >= 0 ? "+" : ""}${a.change.toFixed(2)}%) [${a.type}]\n`;
  msg += `\n📉 ${b("EN ÇOK DÜŞEN:")}\n`;
  for (const a of all.slice(-3).reverse()) msg += `🔴 ${a.name} (${a.change >= 0 ? "+" : ""}${a.change.toFixed(2)}%) [${a.type}]\n`;
  if (prices["BTC"]) {
    const ta = getTA(prices["BTC"].price);
    msg += `\n🔬 ${b("BTC TEKNİK:")}\n${ta.rsiComment}\n${ta.maComment}\n`;
  }
  msg += `\n💡 Mod: ${botMode === "real" ? "✅ Gerçek Veri" : "⚠️ Simüle"}\n\nİyi kazançlar! 🐳`;
  for (const id of subscribers) await sendMsg(id, msg, KB_PRICES_EXTRA);
}

// ── Command dispatcher (shared by message & callback) ─────────────────────
async function handleCommand(chatId: number, cmd: string, firstName?: string) {
  if (cmd === "/start") {
    const name = esc(firstName ?? "Trader");
    await sendMsg(chatId, [
      `🐳 ${b("Whale Monitor Bota Hoş Geldiniz!")}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `Merhaba ${name}! Büyük kripto transferlerini takip ediyorum.`,
      ``,
      `Aşağıdaki butonları kullanabilir veya komut yazabilirsiniz:`,
      ``,
      `📊 Kripto ve BİST fiyatları`,
      `🐳 Balina sinyalleri ve teknik analiz`,
      `🔔 Otomatik alert aboneliği`,
    ].join("\n"), MAIN_KEYBOARD);

  } else if (cmd === "/help") {
    await sendMsg(chatId, [
      `📖 ${b("YARDIM MENÜSÜ")}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `💹 /prices — Kripto fiyatları (Binance)`,
      `📈 /bist — BIST hisse fiyatları`,
      `🐳 /whale — Anlık balina analizi`,
      `🧪 /test_whale — Büyük transfer test`,
      `🔬 /ta — BTC Teknik Analiz`,
      `🔔 /subscribe — Otomatik alertler`,
      `🔕 /unsubscribe — Aboneliği iptal`,
      `ℹ️ /status — Bot modu ve son sorgu`,
      ``,
      `📡 Veri: Binance + Yahoo Finance`,
      `⚙️ Kontrol: Her 15 dakika`,
      `☀️ Sabah raporu: 08:00 TR`,
    ].join("\n"), MAIN_KEYBOARD);

  } else if (cmd === "/subscribe") {
    if (subscribers.has(chatId)) {
      await sendMsg(chatId, `✅ Zaten abonesiniz! Alertler aktif.\nİptal için 🔕 butonuna basın.`,
        inlineKbd([{ text: "🔕 Aboneliği İptal Et", callback_data: "cmd_unsubscribe" }]));
    } else {
      subscribers.add(chatId);
      await sendMsg(chatId, [
        `✅ ${b("Başarıyla Abone Oldunuz!")}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `🐳 Balina alertleri artık size gelecek`,
        `📊 Her 15 dakikada kontrol edilir`,
        `☀️ Sabah 08:00 günlük rapor`,
        `Toplam abone: ${subscribers.size}`,
      ].join("\n"),
        inlineKbd(
          [{ text: "💹 Fiyatlar", callback_data: "cmd_prices" }, { text: "🐳 Balina Alert", callback_data: "cmd_whale" }],
          [{ text: "🔕 Aboneliği İptal Et", callback_data: "cmd_unsubscribe" }]
        ));
    }

  } else if (cmd === "/unsubscribe") {
    if (subscribers.has(chatId)) {
      subscribers.delete(chatId);
      await sendMsg(chatId, `🔕 Aboneliğiniz iptal edildi.`,
        inlineKbd([{ text: "🔔 Yeniden Abone Ol", callback_data: "cmd_subscribe" }]));
    } else {
      await sendMsg(chatId, `ℹ️ Zaten abone değilsiniz.`,
        inlineKbd([{ text: "🔔 Abone Ol", callback_data: "cmd_subscribe" }]));
    }

  } else if (cmd === "/prices") {
    await sendMsg(chatId, "⏳ Fiyatlar çekiliyor...");
    let prices = await fetchBinancePrices();
    let note = "";
    if (!prices) { prices = simulateCryptoPrices(); note = `⚠️ ${b("[Simüle Mod]")}`; }
    await sendMsg(chatId, fmtCrypto(prices, note), KB_PRICES_EXTRA);

  } else if (cmd === "/bist") {
    await sendMsg(chatId, "⏳ BİST verileri çekiliyor...");
    await sendMsg(chatId, fmtBist(await fetchBistPrices()), KB_BIST_EXTRA);

  } else if (cmd === "/whale") {
    await sendMsg(chatId, "🔍 Balina hareketi analiz ediliyor...");
    let prices = await fetchBinancePrices();
    if (!prices) prices = simulateCryptoPrices();
    await sendMsg(chatId, fmtWhale(generateWhale(), prices), KB_WHALE_EXTRA);

  } else if (cmd === "/test_whale") {
    let prices = await fetchBinancePrices();
    if (!prices) prices = simulateCryptoPrices();
    await sendMsg(chatId, fmtWhale(generateWhale(true), prices), KB_WHALE_EXTRA);

  } else if (cmd === "/ta") {
    await sendMsg(chatId, "🔬 Teknik analiz hesaplanıyor...");
    let prices = await fetchBinancePrices();
    if (!prices) prices = simulateCryptoPrices();
    await sendMsg(chatId, fmtTA(prices["BTC"]?.price ?? 67500), KB_TA_EXTRA);

  } else if (cmd === "/status") {
    const now = turkeyTime();
    const lastStr = lastQueryTime ? formatTurkeyTime(new Date(lastQueryTime)) : "Henüz yapılmadı";
    const modeStr = botMode === "real" ? "✅ Gerçek Veri (Binance)"
      : botMode === "simulated" ? "⚠️ Simüle Mod" : "❓ Bilinmiyor";
    let status = [
      `ℹ️ ${b("BOT DURUM RAPORU")}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🤖 @Balinasignals_bot`,
      `⚙️ Mod: ${modeStr}`,
      `👥 Abone: ${subscribers.size} kullanıcı`,
      `🕐 ${formatTurkeyTime(now)} (TR)`,
      `📡 Son Sorgu: ${lastStr}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `📊 Kontrol: Her 15 dk | ☀️ 08:00 TR`,
    ].join("\n");
    const p = lastQueryResult?.["prices"] as Record<string, PriceData> | undefined;
    if (p?.["BTC"]) {
      const btc = p["BTC"]!;
      status += `\n\n💰 Son BTC: $${btc.price.toLocaleString("en-US", { maximumFractionDigits: 0 })} (${btc.change24h >= 0 ? "+" : ""}${btc.change24h.toFixed(2)}%)`;
    }
    await sendMsg(chatId, status, KB_STATUS_EXTRA);
  }
}

// ── Incoming update handler ────────────────────────────────────────────────
interface TgMessage {
  message_id: number;
  chat: { id: number };
  from?: { first_name?: string };
  text?: string;
}
interface TgCallbackQuery {
  id: string;
  from: { id: number; first_name?: string };
  message?: { chat: { id: number } };
  data?: string;
}

export async function handleUpdate(update: { message?: TgMessage; callback_query?: TgCallbackQuery }) {
  // ── Inline button press ───────────────────────────────────────────────────
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat.id ?? cb.from.id;
    await answerCallback(cb.id); // dismiss loading spinner immediately
    const data = cb.data ?? "";
    // Map callback_data to command
    const cmdMap: Record<string, string> = {
      cmd_prices: "/prices", cmd_bist: "/bist", cmd_whale: "/whale",
      cmd_test_whale: "/test_whale", cmd_ta: "/ta", cmd_subscribe: "/subscribe",
      cmd_unsubscribe: "/unsubscribe", cmd_status: "/status",
    };
    const cmd = cmdMap[data];
    if (cmd) await handleCommand(chatId, cmd, cb.from.first_name);
    return;
  }

  // ── Regular message ───────────────────────────────────────────────────────
  const msg = update.message;
  if (!msg?.text) return;
  const chatId = msg.chat.id;
  const raw = msg.text.split("@")[0]?.trim() ?? "";

  // Map reply keyboard button text to commands
  const buttonMap: Record<string, string> = {
    "💹 Fiyatlar": "/prices",
    "📈 BİST Hisseleri": "/bist",
    "🐳 Balina Alert": "/whale",
    "🔬 Teknik Analiz": "/ta",
    "🔔 Abone Ol": "/subscribe",
    "🔕 Aboneliği İptal": "/unsubscribe",
    "🧪 Test Alert": "/test_whale",
    "ℹ️ Bot Durumu": "/status",
  };

  const cmd = buttonMap[raw] ?? raw;
  await handleCommand(chatId, cmd, msg.from?.first_name);
}

// ── Initialize (called from server startup) ────────────────────────────────
export async function initBot() {
  if (!TOKEN) {
    console.warn("⚠️ TELEGRAM_BOT_TOKEN eksik — bot başlatılamıyor.");
    return;
  }
  await registerWebhook();
  setTimeout(() => void performCheck(), 3000);
  cron.schedule("*/15 * * * *", () => void performCheck());
  cron.schedule("0 5 * * *", () => void sendMorningReport(), { timezone: "UTC" });
  console.log("🐳 Whale Bot başlatıldı (webhook + butonlar). Cron aktif.");
}
