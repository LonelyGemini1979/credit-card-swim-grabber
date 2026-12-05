const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SECRET_FILE = path.join(ROOT, 'state', 'secret.json');
const ENV_FILE = path.join(ROOT, '.env');

function loadDotEnv() {
  try {
    if (!fs.existsSync(ENV_FILE)) return;
    const lines = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx <= 0) continue;
      const key = trimmed.slice(0, idx).trim();
      const value = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
        process.env[key] = value;
      }
    }
  } catch {
    // Ignore malformed optional .env files; explicit env vars or state/secret.json can still be used.
  }
}

loadDotEnv();

function readSecretFile() {
  try {
    if (!fs.existsSync(SECRET_FILE)) return {};
    return JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8'));
  } catch {
    return {};
  }
}

const secrets = readSecretFile();
const PHONE_NUMBER = process.env.VENUE_PHONE_NUMBER || secrets.PHONE_NUMBER || secrets.phoneNumber || '';
const CONTACT_NAME = process.env.VENUE_CONTACT_NAME || secrets.CONTACT_NAME || secrets.contactName || '联系人';
const CARD_SEGMENTS = (process.env.VENUE_CARD_SEGMENTS || secrets.CARD_SEGMENTS || secrets.cardSegments || '')
  .toString()
  .split(/[\s,;|]+/)
  .map(v => v.trim())
  .filter(Boolean);

// 各酒店池开放时间（用于 fastpath 构造 createOrder URL 的 validTimeStar/validTimeEnd 参数；
// 与酒店详情页时间选择器展示的开放时段一致，来源 2026-08-29 实战日志）
const POOL_HOURS = {
  shangriLa: { start: '6:00', end: '22:00' },
  regent: { start: '6:00', end: '22:00' },
  intercontinentalExpo: { start: '6:00', end: '21:00' },
};

const HOTELS = {
  // fastpath: 09:00 首枪是否走"预埋订单页直发"快路径（仅对 9:00 放量的首枪生效，
  // 失败自动回退完整 UI 流程）。默认只有HotelA开（额度秒预约的热门标的）。
  shangriLa: {
    name: '上海HotelA酒店',
    itemId: '10205271000090',
    fastpath: true,
  },
  regent: {
    name: '上海浦东HotelE酒店',
    itemId: '10205271000088',
    fastpath: false,
  },
  intercontinentalExpo: {
    name: 'HotelB酒店',
    itemId: '10205271000199',
    fastpath: false,
  },
};

for (const hotel of Object.values(HOTELS)) {
  hotel.url = `https://gym.venue.com/mer/item/info?mer_item_id=${hotel.itemId}`;
}

const VENUE_ITEM_URL = HOTELS.shangriLa.url;

// ── 放号时刻（2026-09-07 官方从 9:00 改为 9:15 放量）──
// 所有守时逻辑（timing.js / fastpath 直发）统一从这里取值
const RELEASE_TIME = { hour: 9, minute: 15 };
const NINE_AM_BUFFER_MS = 300;

// ── 快路径（预埋订单页直发）参数，均可在运行前调整 ──
const FASTPATH = {
  // mer_id 固定（Partner 无限卡健身/健身权益商户）
  merId: '1020527',
  // createOrder 页面路径前缀。
  // 【2026-09-12 修复】原为 wellness.venue.com 绝对 URL：脚本/酒店配置全程在
  // gym.venue.com 域上（cookie/业务会话 referer 均基于 gym），直接 goto wellness 域的
  // createOrder 会因缺 gym → wellness 跳转链路建立的会话状态而被服务端拒绝渲染
  // （提交按钮不出现，09-12 实战日志 fastpath 即 submit-button-not-ready）。
  // UI 流程的 createOrder 是在 gym.venue.com 详情页上下文里点击"预定"后由页面自身
  // 跳转（referer/cookie 上下文完整）。现改为 gym 域绝对 URL，与酒店详情页同源，
  // 服务端自行处理跨域跳转。若实测 gym 域 302 回 wellness，页面会话链路仍完整。
  createOrderPath: 'https://gym.venue.com/orders/fitnessslot/createOrder',
  // 09:00:00 之后再等多久点击提交（毫秒）。服务器 9:00 整放量，本地时钟与服务器
  // 可能有几十 ms 偏差，太小会在 8:59:59.9xx 被拒（oid=null），太大失去先手。
  fireBufferMs: 50,
  // 9:00 前多久开始预埋订单页（毫秒）。页面要完成 goto + 渲染 + 填联系人。
  prepareLeadMs: 30 * 1000,
  // goto createOrder 页面的超时（毫秒）
  gotoTimeoutMs: 15 * 1000,
  // 等待"提交订单"按钮就绪的超时（毫秒）。
  // 【2026-09-12 修复】原 10s：09-12 实战 09:14:30 预埋 goto 完成后，10s 窗口内页面
  // 一直未渲染提交按钮（09:14:40 判 submit-button-not-ready），但 09:15:00 放量后
  // 服务端才生成订单上下文。预埋页就绪窗口必须覆盖放量时刻，否则预埋必然白埋。
  submitReadyTimeoutMs: 55 * 1000,
  // 点击提交后等待订单详情页/错误弹窗出现的超时（毫秒）
  submitResultTimeoutMs: 10 * 1000,
  // 快路径整体预算：超过这个时长还没就绪就放弃快路径、回退 UI 流程（毫秒）
  totalBudgetMs: 40 * 1000,
};

// ── UI 链路提速参数（改造 A），替代原先散落的固定 sleep ──
const SPEED = {
  // 点"预定"后等待 createOrder 跳转的超时（毫秒）。到达即继续，超时才走 evaluate 兜底检查
  bookingNavTimeoutMs: 3000,
  // createOrder 页"提交订单"按钮出现等待（毫秒）
  submitAppearTimeoutMs: 2000,
  // 有弹窗被实际关闭后的 settle 等待（毫秒）；无弹窗时完全跳过
  popupSettleMs: 400,
  // 时间弹窗打开后的等待（毫秒）：先短等 + 条件检测，不再固定 1500
  pickerOpenWaitMs: 400,
};


module.exports = {
  ROOT,
  HOTELS,
  URLS: {
    // 必须带 cid/backUrl。裸 /user/login 会生成 aliasID/sid，但没有 thisCid/业务会话，
    // 后续 createOrder 会被重定向回登录页（表现为“登录态丢了”）。
    login: `https://gym.venue.com/user/login?cid=121&backUrl=${encodeURIComponent(VENUE_ITEM_URL)}`,
    list: 'https://gym.venue.com//mer/lists?city=321&cid=121&mer_id=1020527&city_name=%E4%B8%8A%E6%B5%B7&mer_price_id=2079',
    item: VENUE_ITEM_URL,
    home: 'https://gym.venue.com/',
    cardAuthHost: 'https://vtravel.link2shops.com/',
  },
  TEXT: {
    hotelName: '上海HotelA酒店',
    packageName: 'Partner无限卡0元尊享高档健身',
    reserveNow: '立即预定',
    cityBeijing: '北京',
    cityShanghai: '上海',
    targetTime: '7:00',
    selectBookingTime: '请选择预定时间',
    bookingButton: '预定',
    submitOrder: '提交订单',
    knowIt: '知道了',
    confirm: '确认',
    agreement: '用户协议及隐私条款',
    agreementConfirm: '我已阅读并同意',
    jumpToVerify: '跳转验卡',
    jumpNow: '立即跳转',
    agreeAndVerify: '同意并前往验证',
  },
  PHONE_NUMBER,
  CONTACT_NAME,
  CARD_SEGMENTS,
  HOTEL_NAME: '上海HotelA酒店',
  TARGET_TIME_TEXT: '7:00',
  PROFILE_DIR: path.join(ROOT, 'profiles', 'venue-main'),
  LOG_DIR: path.join(ROOT, 'logs'),
  SCREENSHOT_DIR: path.join(ROOT, 'screenshots'),
  STATE_DIR: path.join(ROOT, 'state'),
  DEBUG_DIR: path.join(ROOT, 'debug'),
  USER_SCRIPT_PATH: path.join(ROOT, 'userscripts', 'venue-helper.user.js'),
  BOOKING_PREPARE_SECONDS: 10,
  RELEASE_TIME,
  NINE_AM_BUFFER_MS,
  POOL_HOURS,
  FASTPATH,
  SPEED,
  // 构造 createOrder 直达 URL（fastpath 用）。date 为 Date 对象，hour 如 '7:00'。
  buildCreateOrderUrl(hotelKey, date, hour) {
    const hotel = HOTELS[hotelKey];
    const hours = POOL_HOURS[hotelKey] || { start: '6:00', end: '22:00' };
    const pad = n => String(n).padStart(2, '0');
    const bookDay = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const params = new URLSearchParams({
      mer_item_id: hotel.itemId,
      mer_id: FASTPATH.merId,
      book_day: bookDay,
      hour,
      validTimeStar: hours.start,
      validTimeEnd: hours.end,
    });
    return `${FASTPATH.createOrderPath}?${params.toString()}`;
  },
  LOGIN_IDLE_TIMEOUT_MS: 10 * 60 * 1000, // 验证码 10 分钟内有效
  TASK_STATE_FILE: path.join(ROOT, 'state', 'task-state.json'),
  SMS_CODE_FILE: path.join(ROOT, 'state', 'sms-code-input.txt'),
  // 短信优先级过滤关键字（非强依赖）。脚本会先尝试匹配此关键字的短信，
  // 若未命中则 fallback 到同手机号+时间窗口内任意含 6 位码的短信。
  // 旧签名已过期；新签名也可能变，变更时同步更新 SMS_FILTER_TEXT。
  // 因此只作为优先级提示，不做硬过滤。
  SMS_FILTER_TEXT: '%BOOKING_SMS_SENDER%',
};
