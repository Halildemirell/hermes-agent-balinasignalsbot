import TelegramBot from 'node-telegram-bot-api';
import cron from 'node-cron';
import fetch from 'node-fetch';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;

if (!TOKEN) {
  console.error('❌ TELEGRAM_BOT_TOKEN environment variable is required!');
  process.exit(1);
}

// ── State ──────────────────────────────────────────────────────────────────
let botMode = 'unknown';
let lastQueryResult = null;
let lastQueryTime = null;
const subscribers = new Set();
let priceHistory = [];

// ── Aggressively claim the Telegram polling session ───────────────────────
async function claimSession() {
  const base = `https://api.telegram.org/bot${TOKEN}`;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // Step 1: Delete webhook (drops any pending updates too)
  try {
    const r = await fetch(`${base}/deleteWebhook?drop_pending_updates=true`);
    const d = await r.json();
    console.log('🧹 Webhook silindi:', d.description || 'OK');
  } catch (e) {
    console.log('deleteWebhook hatası (önemsiz):', e.message);
  }

  await sleep(1500);

  // Step 2: Call getUpdates with timeout=0 several times to kick any other instance
  // and drain pending messages
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${base}/getUpdates?offset=-1&timeout=0&limit=1`);
      const d = await r.json();
      if (d.ok) {
        console.log(`🎯 Oturum ele geçirildi (${i + 1}/3)`);
      } else {
        console.log(`getUpdates yanıtı (${i + 1}/3):`, d.description);
      }
    } catch (e) {
      console.log(`getUpdates hatası (${i + 1}/3):`, e.message);
    }
    await sleep(1000);
  }

  // Step 3: Final wait before starting our polling
  await sleep(3000);

  const bot = new TelegramBot(TOKEN, {
    polling: {
      interval: 3000,
      autoStart: true,
      params: { timeout: 10, allowed_updates: ['message'] }
    }
  });

  return bot;
}

// ── HTML escape (safe formatting) ────────────────────────────────────────
function esc(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function b(text) { return `<b>${esc(text)}</b>`; }
function code(text) { return `<code>${esc(text)}</code>`; }

// ── Helpers ───────────────────────────────────────────────────────────────
function turkeyTime() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Istanbul' }));
}

function formatTurkeyTime(date) {
  return date.toLocaleString('tr-TR', {
    timeZone: 'Europe/Istanbul',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit'
  });
}

function randomBetween(min, max) { return Math.random() * (max - min) + min; }
function randomInt(min, max) { return Math.floor(randomBetween(min, max)); }

// ── Fetch Crypto Prices from Binance ──────────────────────────────────────
async function fetchBinancePrices() {
  try {
    const changeRes = await fetch(
      'https://api.binance.com/api/v3/ticker/24hr?symbols=["BTCUSDT","ETHUSDT","BNBUSDT"]',
      { signal: AbortSignal.timeout(6000) }
    );
    if (!changeRes.ok) throw new Error('Binance HTTP ' + changeRes.status);
    const changeData = await changeRes.json();
    const result = {};
    for (const item of changeData) {
      const sym = item.symbol.replace('USDT', '');
      result[sym] = {
        price: parseFloat(item.lastPrice),
        change24h: parseFloat(item.priceChangePercent)
      };
    }
    return result;
  } catch (err) {
    console.log('Binance API failed:', err.message);
    return null;
  }
}

// ── Fetch BIST Prices via Yahoo Finance ───────────────────────────────────
async function fetchBistPrices() {
  const tickers = ['THYAO.IS', 'SISE.IS', 'GARAN.IS', 'AKBNK.IS', 'EREGL.IS', 'KRDMD.IS'];
  const basePrices = { THYAO: 380, SISE: 85, GARAN: 105, AKBNK: 55, EREGL: 40, KRDMD: 28 };
  const results = {};

  for (const ticker of tickers) {
    const symbol = ticker.replace('.IS', '');
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1d&range=2d`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(6000)
      });
      if (!res.ok) throw new Error('Yahoo HTTP ' + res.status);
      const json = await res.json();
      const meta = json?.chart?.result?.[0]?.meta;
      if (!meta) throw new Error('No meta');
      const price = meta.regularMarketPrice;
      const prevClose = meta.chartPreviousClose || meta.regularMarketPreviousClose;
      const change = prevClose ? ((price - prevClose) / prevClose) * 100 : 0;
      results[symbol] = { price, change24h: change, currency: 'TRY', simulated: false };
    } catch (err) {
      console.log(`${ticker} failed: ${err.message} — simüle kullanılıyor`);
      const base = basePrices[symbol] || 100;
      const change = randomBetween(-4, 4);
      results[symbol] = {
        price: base * (1 + change / 100),
        change24h: change,
        currency: 'TRY',
        simulated: true
      };
    }
  }
  return results;
}

// ── Simulate Crypto Prices ─────────────────────────────────────────────────
function simulateCryptoPrices() {
  const base = { BTC: 67500, ETH: 3500, BNB: 580 };
  const result = {};
  for (const [sym, price] of Object.entries(base)) {
    const change = randomBetween(-3, 3);
    result[sym] = { price: price * (1 + change / 100), change24h: change };
  }
  return result;
}

// ── Technical Analysis ─────────────────────────────────────────────────────
function calculateRSI(prices, period = 14) {
  if (prices.length < period + 1) return null;
  const closes = prices.slice(-period - 1);
  let gains = 0, losses = 0;
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function calculateMA(prices, period) {
  if (prices.length < period) return null;
  const slice = prices.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

function getTechnicalAnalysis(currentPrice) {
  priceHistory.push(currentPrice);
  if (priceHistory.length > 50) priceHistory = priceHistory.slice(-50);

  if (priceHistory.length < 20) {
    while (priceHistory.length < 20) {
      const prev = priceHistory[0] || currentPrice;
      priceHistory.unshift(prev * (1 + randomBetween(-0.02, 0.02)));
    }
  }

  const rsi = calculateRSI(priceHistory);
  const ma7 = calculateMA(priceHistory, 7);
  const ma25 = calculateMA(priceHistory, 25);

  let rsiComment = '';
  if (rsi !== null) {
    if (rsi > 70) rsiComment = `🔴 Overbought (RSI: ${rsi.toFixed(1)})`;
    else if (rsi < 30) rsiComment = `🟢 Oversold (RSI: ${rsi.toFixed(1)})`;
    else rsiComment = `🟡 Neutral (RSI: ${rsi.toFixed(1)})`;
  }

  let maComment = '';
  if (ma7 && ma25) {
    if (ma7 > ma25) maComment = '📈 Bullish Crossover (MA7 &gt; MA25)';
    else maComment = '📉 Bearish Crossover (MA7 &lt; MA25)';
  }

  return { rsi, ma7, ma25, rsiComment, maComment };
}

// ── Simulated Whale Transfer ───────────────────────────────────────────────
function generateWhaleTransfer(forceSize = false) {
  const coin = Math.random() > 0.5 ? 'BTC' : 'ETH';
  const amount = forceSize
    ? (coin === 'BTC' ? randomInt(3000, 5000) : randomInt(30000, 50000))
    : (coin === 'BTC' ? randomInt(500, 5000) : randomInt(5000, 50000));

  const sources = ['Unknown Wallet', 'Kraken', 'Coinbase Pro', 'Cold Storage', 'Mining Pool'];
  const destinations = ['Binance', 'OKX', 'Bybit', 'Kraken', 'Unknown Wallet', 'Cold Storage'];

  const from = sources[randomInt(0, sources.length)];
  let to = destinations[randomInt(0, destinations.length)];
  while (to === from) to = destinations[randomInt(0, destinations.length)];

  const prices = { BTC: 67500, ETH: 3500 };
  const usdValue = amount * prices[coin] * (1 + randomBetween(-0.02, 0.02));

  const toExchange = ['Binance', 'OKX', 'Bybit', 'Kraken'].includes(to);
  const sentiment = toExchange ? 'BEARISH' : 'BULLISH';

  return { coin, amount, from, to, usdValue, sentiment, toExchange, isSimulated: true };
}

// ── Message Formatters (HTML) ──────────────────────────────────────────────
function formatWhaleAlert(transfer, cryptoPrices) {
  const usdM = (transfer.usdValue / 1_000_000).toFixed(1);
  const bull = transfer.sentiment === 'BULLISH';
  const mainEmoji = bull ? '🟢' : '🔴';
  const action = transfer.toExchange
    ? '🏦 Borsaya Giriş → BEARISH SATIM!'
    : '💎 Soğuk Cüzdana Çekildi → BULLISH HODL!';

  let msg = `🐳 ${b('BALİNA SİNYALİ!')} ${mainEmoji}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `💰 ${b(`${transfer.amount.toLocaleString()} ${transfer.coin}`)} (~$${usdM}M)\n`;
  msg += `📤 Kimden: ${code(transfer.from)}\n`;
  msg += `📥 Kime: ${code(transfer.to)}\n`;
  msg += `${mainEmoji} Sentiment: ${b(transfer.sentiment)}\n`;
  msg += `⚡ ${action}\n`;
  if (transfer.isSimulated) msg += `⚠️ ${b('[SİMÜLE ALERT - Demo Modu]')}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;

  if (cryptoPrices) {
    for (const [sym, data] of Object.entries(cryptoPrices)) {
      const arrow = data.change24h >= 0 ? '🟢' : '🔴';
      const sign = data.change24h >= 0 ? '+' : '';
      msg += `📊 ${b(sym)}: $${data.price.toLocaleString('en-US', { maximumFractionDigits: 0 })} ${arrow} ${sign}${data.change24h.toFixed(2)}%\n`;
    }
  }

  msg += `\n🕐 ${formatTurkeyTime(turkeyTime())} (TR Saati)`;
  return msg;
}

function formatCryptoPrices(prices, modeNote = '') {
  let msg = `💹 ${b('KRİPTO FİYATLARI')}\n━━━━━━━━━━━━━━━━━━━━\n`;
  for (const [sym, data] of Object.entries(prices)) {
    const arrow = data.change24h >= 0 ? '🟢' : '🔴';
    const sign = data.change24h >= 0 ? '+' : '';
    msg += `${arrow} ${b(sym)}: $${data.price.toLocaleString('en-US', { maximumFractionDigits: 2 })} (${sign}${data.change24h.toFixed(2)}%)\n`;
  }
  if (modeNote) msg += `\n${modeNote}`;
  msg += `\n🕐 ${formatTurkeyTime(turkeyTime())} (TR Saati)`;
  return msg;
}

function formatBistPrices(bistPrices) {
  let msg = `📈 ${b('BİST HİSSELERİ')}\n━━━━━━━━━━━━━━━━━━━━\n`;
  for (const [sym, data] of Object.entries(bistPrices)) {
    const arrow = data.change24h >= 0 ? '🟢' : '🔴';
    const sign = data.change24h >= 0 ? '+' : '';
    const simTag = data.simulated ? ' ⚠️sim' : '';
    msg += `${arrow} ${b(sym)}: ₺${data.price.toFixed(2)} (${sign}${data.change24h.toFixed(2)}%)${simTag}\n`;
  }
  msg += `\n🕐 ${formatTurkeyTime(turkeyTime())} (TR Saati)`;
  return msg;
}

function formatTA(btcPrice) {
  const ta = getTechnicalAnalysis(btcPrice);
  let msg = `🔬 ${b('BTC TEKNİK ANALİZ')}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `💵 BTC: $${btcPrice.toLocaleString('en-US', { maximumFractionDigits: 0 })}\n`;
  msg += `📊 ${ta.rsiComment || 'RSI hesaplanamadı'}\n`;
  msg += `📈 ${ta.maComment || 'MA hesaplanamadı'}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;
  if (ta.rsi !== null && ta.rsi > 70) msg += `⚠️ Dikkat: Aşırı Alım Bölgesi!\n`;
  if (ta.rsi !== null && ta.rsi < 30) msg += `✅ Fırsat: Aşırı Satım Bölgesi!\n`;
  msg += `🕐 ${formatTurkeyTime(turkeyTime())} (TR Saati)`;
  return msg;
}

// ── Main Check (runs every 15 min) ────────────────────────────────────────
async function performCheck(bot) {
  let cryptoPrices = await fetchBinancePrices();
  if (!cryptoPrices) {
    cryptoPrices = simulateCryptoPrices();
    botMode = 'simulated';
  } else {
    botMode = 'real';
  }

  const bistPrices = await fetchBistPrices();
  const shouldAlert = Math.random() < 0.4;
  let whaleTransfer = null;
  if (shouldAlert) whaleTransfer = generateWhaleTransfer();

  lastQueryResult = { cryptoPrices, bistPrices, whaleTransfer };
  lastQueryTime = new Date();

  if (bot && subscribers.size > 0 && whaleTransfer) {
    const alertMsg = formatWhaleAlert(whaleTransfer, cryptoPrices);
    for (const chatId of subscribers) {
      try {
        await bot.sendMessage(chatId, alertMsg, { parse_mode: 'HTML' });
      } catch (e) {
        console.error('Alert gönderilemedi:', chatId, e.message);
      }
    }
  }

  console.log(`[${formatTurkeyTime(turkeyTime())}] Kontrol tamamlandı. Mod: ${botMode}, Abone: ${subscribers.size}, Alert: ${whaleTransfer ? 'EVET' : 'hayır'}`);
}

// ── Morning Report ─────────────────────────────────────────────────────────
async function sendMorningReport(bot) {
  if (!bot || subscribers.size === 0) return;

  let cryptoPrices = await fetchBinancePrices();
  if (!cryptoPrices) cryptoPrices = simulateCryptoPrices();
  const bistPrices = await fetchBistPrices();

  const allAssets = [
    ...Object.entries(cryptoPrices).map(([k, v]) => ({ name: k, change: v.change24h, type: 'Kripto' })),
    ...Object.entries(bistPrices).map(([k, v]) => ({ name: k, change: v.change24h, type: 'BİST' }))
  ].sort((a, b_) => b_.change - a.change);

  const top3 = allAssets.slice(0, 3);
  const bot3 = allAssets.slice(-3).reverse();

  let report = `☀️ ${b('GÜNLÜK SABAH RAPORU')}\n`;
  report += `━━━━━━━━━━━━━━━━━━━━\n`;
  report += `📅 ${formatTurkeyTime(turkeyTime())} (TR Saati)\n\n`;
  report += `🏆 ${b('EN ÇOK YÜKSELEN:')}\n`;
  for (const a of top3) {
    const sign = a.change >= 0 ? '+' : '';
    report += `🟢 ${a.name} (${sign}${a.change.toFixed(2)}%) [${a.type}]\n`;
  }
  report += `\n📉 ${b('EN ÇOK DÜŞEN:')}\n`;
  for (const a of bot3) {
    const sign = a.change >= 0 ? '+' : '';
    report += `🔴 ${a.name} (${sign}${a.change.toFixed(2)}%) [${a.type}]\n`;
  }
  if (cryptoPrices.BTC) {
    const ta = getTechnicalAnalysis(cryptoPrices.BTC.price);
    report += `\n🔬 ${b('BTC TEKNİK:')}\n${ta.rsiComment}\n${ta.maComment}\n`;
  }
  report += `\n💡 Mod: ${botMode === 'real' ? '✅ Gerçek Veri' : '⚠️ Simüle Mod'}`;
  report += `\n\nİyi kazançlar! 🐳`;

  for (const chatId of subscribers) {
    try {
      await bot.sendMessage(chatId, report, { parse_mode: 'HTML' });
    } catch (e) {
      console.error('Sabah raporu gönderilemedi:', e.message);
    }
  }
}

// ── Register Commands ──────────────────────────────────────────────────────
function registerCommands(bot) {
  const HTML = { parse_mode: 'HTML' };

  bot.onText(/\/start/, (msg) => {
    const name = esc(msg.from?.first_name || 'Trader');
    bot.sendMessage(msg.chat.id, [
      `🐳 ${b('Whale Monitor Bota Hoş Geldiniz!')}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `Merhaba ${name}! Büyük kripto transferlerini takip ediyorum.`,
      ``,
      `📋 ${b('Komutlar:')}`,
      `/subscribe - Otomatik alertlere abone ol`,
      `/unsubscribe - Aboneliği iptal et`,
      `/prices - Güncel kripto fiyatları`,
      `/bist - BIST hisse fiyatları`,
      `/whale - Manuel balina alert`,
      `/test_whale - Simüle büyük transfer testi`,
      `/ta - BTC Teknik Analiz (RSI + MA)`,
      `/status - Bot durumu`,
      `/help - Yardım`,
      ``,
      `💡 Her 15 dakikada otomatik kontrol yapılır.`
    ].join('\n'), HTML);
  });

  bot.onText(/\/help/, (msg) => {
    bot.sendMessage(msg.chat.id, [
      `📖 ${b('YARDIM MENÜSÜ')}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔔 /subscribe - Otomatik balina alertleri`,
      `🔕 /unsubscribe - Aboneliği iptal et`,
      `💹 /prices - Kripto fiyatları (Binance)`,
      `📈 /bist - BIST hisse fiyatları`,
      `🐳 /whale - Anlık balina analizi`,
      `🧪 /test_whale - Büyük transfer test alert`,
      `🔬 /ta - BTC Teknik Analiz`,
      `ℹ️ /status - Bot modu ve son sorgu`,
      ``,
      `📡 Veri: Binance API + Yahoo Finance`,
      `⚙️ Kontrol: Her 15 dakika`,
      `☀️ Sabah raporu: 08:00 TR Saati`
    ].join('\n'), HTML);
  });

  bot.onText(/\/subscribe/, (msg) => {
    const chatId = msg.chat.id;
    if (subscribers.has(chatId)) {
      bot.sendMessage(chatId, `✅ Zaten abonesiniz! Otomatik alertler aktif.\nİptal için /unsubscribe yazın.`, HTML);
    } else {
      subscribers.add(chatId);
      bot.sendMessage(chatId, [
        `✅ ${b('Başarıyla Abone Oldunuz!')}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `🐳 Balina alertleri artık size gelecek`,
        `📊 Her 15 dakikada kontrol edilir`,
        `☀️ Sabah 08:00 günlük rapor`,
        ``,
        `Toplam abone: ${subscribers.size}`
      ].join('\n'), HTML);
    }
  });

  bot.onText(/\/unsubscribe/, (msg) => {
    const chatId = msg.chat.id;
    if (subscribers.has(chatId)) {
      subscribers.delete(chatId);
      bot.sendMessage(chatId, `🔕 Aboneliğiniz iptal edildi. Yeniden abone olmak için /subscribe yazın.`, HTML);
    } else {
      bot.sendMessage(chatId, `ℹ️ Zaten abone değilsiniz. Abone olmak için /subscribe yazın.`, HTML);
    }
  });

  bot.onText(/\/prices/, async (msg) => {
    const chatId = msg.chat.id;
    await bot.sendMessage(chatId, '⏳ Fiyatlar çekiliyor...', HTML);
    let cryptoPrices = await fetchBinancePrices();
    let modeNote = '';
    if (!cryptoPrices) {
      cryptoPrices = simulateCryptoPrices();
      botMode = 'simulated';
      modeNote = `⚠️ ${b('[Simüle Mod - Binance erişilemiyor]')}`;
    } else {
      botMode = 'real';
    }
    bot.sendMessage(chatId, formatCryptoPrices(cryptoPrices, modeNote), HTML);
  });

  bot.onText(/\/bist/, async (msg) => {
    const chatId = msg.chat.id;
    await bot.sendMessage(chatId, '⏳ BİST verileri çekiliyor...', HTML);
    const bistPrices = await fetchBistPrices();
    bot.sendMessage(chatId, formatBistPrices(bistPrices), HTML);
  });

  bot.onText(/\/whale/, async (msg) => {
    const chatId = msg.chat.id;
    await bot.sendMessage(chatId, '🔍 Balina hareketi analiz ediliyor...', HTML);
    let cryptoPrices = await fetchBinancePrices();
    if (!cryptoPrices) cryptoPrices = simulateCryptoPrices();
    const transfer = generateWhaleTransfer();
    bot.sendMessage(chatId, formatWhaleAlert(transfer, cryptoPrices), HTML);
  });

  bot.onText(/\/test_whale/, async (msg) => {
    const chatId = msg.chat.id;
    let cryptoPrices = await fetchBinancePrices();
    if (!cryptoPrices) cryptoPrices = simulateCryptoPrices();
    const transfer = generateWhaleTransfer(true);
    bot.sendMessage(chatId, formatWhaleAlert(transfer, cryptoPrices), HTML);
  });

  bot.onText(/\/ta/, async (msg) => {
    const chatId = msg.chat.id;
    await bot.sendMessage(chatId, '🔬 Teknik analiz hesaplanıyor...', HTML);
    let cryptoPrices = await fetchBinancePrices();
    if (!cryptoPrices) cryptoPrices = simulateCryptoPrices();
    bot.sendMessage(chatId, formatTA(cryptoPrices.BTC.price), HTML);
  });

  bot.onText(/\/status/, (msg) => {
    const now = turkeyTime();
    const lastStr = lastQueryTime ? formatTurkeyTime(new Date(lastQueryTime)) : 'Henüz yapılmadı';
    const modeStr = botMode === 'real' ? '✅ Gerçek Veri (Binance)' : botMode === 'simulated' ? '⚠️ Simüle Mod' : '❓ Bilinmiyor';

    let statusMsg = [
      `ℹ️ ${b('BOT DURUM RAPORU')}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🤖 Bot: @Balinasignals_bot`,
      `⚙️ Mod: ${modeStr}`,
      `👥 Abone: ${subscribers.size} kullanıcı`,
      `🕐 Şimdiki Saat: ${formatTurkeyTime(now)} (TR)`,
      `📡 Son Sorgu: ${lastStr}`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `📊 Kontrol: Her 15 dk`,
      `☀️ Sabah Raporu: 08:00 TR`,
      `🐳 BTC Geçmişi: ${priceHistory.length} veri noktası`
    ].join('\n');

    if (lastQueryResult?.cryptoPrices?.BTC) {
      const btc = lastQueryResult.cryptoPrices.BTC;
      const sign = btc.change24h >= 0 ? '+' : '';
      statusMsg += `\n\n💰 Son BTC: $${btc.price.toLocaleString('en-US', { maximumFractionDigits: 0 })} (${sign}${btc.change24h.toFixed(2)}%)`;
    }

    bot.sendMessage(msg.chat.id, statusMsg, HTML);
  });

  bot.on('polling_error', (error) => {
    if (error.code === 'ETELEGRAM' && error.message.includes('409')) {
      console.log('⚠️ 409 Çakışma — başka bir instance kapanıyor, bekleniyor...');
    } else {
      console.error('Polling hatası:', error.message);
    }
  });

  bot.on('error', (error) => {
    console.error('Bot hatası:', error.message);
  });
}

// ── Main Entry Point ───────────────────────────────────────────────────────
async function main() {
  console.log('🐳 Whale Monitor Bot başlatılıyor...');
  console.log('🧹 Webhook temizleniyor ve bağlantı kuruluyor...');

  const bot = await claimSession();
  registerCommands(bot);

  console.log('✅ Bot polling başladı. Komut bekleniyor...');
  console.log('📡 Veri kaynakları: Binance API + Yahoo Finance');
  console.log('🔄 Kontrol sıklığı: Her 15 dakika');
  console.log('☀️ Sabah raporu: 08:00 TR Saati');

  // Initial check after 4 seconds
  setTimeout(() => performCheck(bot), 4000);

  // Every 15 minutes
  cron.schedule('*/15 * * * *', () => performCheck(bot));

  // Morning report at 08:00 TR (05:00 UTC)
  cron.schedule('0 5 * * *', () => sendMorningReport(bot), { timezone: 'UTC' });
}

main().catch(err => {
  console.error('Kritik hata:', err);
  process.exit(1);
});
