// Cloudflare Pages Function: POST /api/book
//
// تستقبل طلب الحجز من الصفحة، تتحقق منه، وتبعت تنبيه واتساب
// لرقم استقبال الحجوزات باستخدام أسرار البيئة فقط (لا توضع في الكود أبدًا):
//   GREEN_API_ID_INSTANCE  رقم instance في GREEN-API
//   GREEN_API_TOKEN        توكن GREEN-API
//   GREEN_API_HOST         اختياري: https://api.green-api.com
//   GREEN_API_CHAT_ID      اختياري: رقم الاستقبال بصيغة 2015...@c.us
//   CALLMEBOT_PHONE        بديل: رقم الواتساب المفعّل عليه CallMeBot
//   CALLMEBOT_APIKEY       بديل: مفتاح CallMeBot
//   TELEGRAM_BOT_TOKEN     اختياري: توكن بوت تيليجرام لتنبيه فوري إضافي
//   TELEGRAM_CHAT_ID       اختياري: معرف محادثة تيليجرام المستلمة
//
// لو الأسرار مش موجودة أو الإرسال فشل، بترجع رابط wa.me جاهز
// بالبيانات عشان المستخدم يبعته بنفسه. بيانات الحجز لا تُخزّن هنا.

const BOOKING_WHATSAPP = "201553784645"; // رقم استقبال الحجوزات (احتياطي wa.me)

const VISIT_TYPES = [
  "كشف نسا وتوليد",
  "متابعة حمل",
  "متابعة ما بعد الولادة",
  "تأخر إنجاب ومتابعة",
  "أخرى",
  "تأخر إنجاب",
  "متابعة / استشارة",
];
const PERIODS = ["صباحًا", "مساءً", "أي وقت مناسب", "أي وقت"];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function clean(value, maxLen) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function toLatinDigits(s) {
  return String(s == null ? "" : s)
    .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d))
    .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d));
}

function normalizeEgyptianPhone(raw) {
  let s = toLatinDigits(raw).replace(/[\s\-()]/g, "");
  if (s.startsWith("+20")) s = "0" + s.slice(3);
  else if (s.startsWith("0020")) s = "0" + s.slice(4);
  else if (s.startsWith("20") && s.length === 12) s = "0" + s.slice(2);
  return /^01[0125]\d{8}$/.test(s) ? s : null;
}

function formatDateAr(iso) {
  const p = String(iso || "").split("-");
  if (p.length !== 3) return String(iso || "");
  const d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
  if (isNaN(d.getTime())) return String(iso || "");
  try {
    return new Intl.DateTimeFormat("ar-EG", {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(d);
  } catch {
    return iso;
  }
}

function buildBookingMessage(b) {
  const lines = [
    "🌸 طلب حجز جديد — دكتورة إيمان شعبان",
    "الاسم: " + b.name,
    "الموبايل: " + b.phone,
    "نوع الكشف: " + b.visitType,
    "اليوم المفضل: " + formatDateAr(b.date),
    "الفترة المفضلة: " + b.period,
  ];
  if (b.notes) lines.push("ملاحظات: " + b.notes);
  lines.push("من فضلكم تأكيد الموعد النهائي على واتساب.");
  return lines.join("\n");
}

function fallback(b, reason) {
  return json({
    ok: false,
    reason,
    fallbackUrl:
      "https://wa.me/" +
      BOOKING_WHATSAPP +
      "?text=" +
      encodeURIComponent(buildBookingMessage(b)),
  });
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method !== "POST") {
    return json({ ok: false, reason: "method_not_allowed" }, 405);
  }

  let data;
  try {
    data = await request.json();
  } catch {
    return json({ ok: false, reason: "invalid_json" }, 400);
  }
  if (!data || typeof data !== "object") {
    return json({ ok: false, reason: "invalid_body" }, 400);
  }

  // Honeypot ضد السبام: الحقل المخفي لو اتملى، نرجّع نجاح صامت من غير إرسال
  if (clean(data.website, 100)) {
    return json({ ok: true, mode: "ignored" });
  }

  const booking = {
    name: clean(data.name, 80),
    phone: normalizeEgyptianPhone(data.phone),
    visitType: clean(data.visitType, 60),
    date: clean(data.date, 10),
    period: clean(data.period, 30),
    notes: clean(data.notes, 500),
  };

  const todayUtc = new Date().toISOString().slice(0, 10);
  const maxDate = new Date(Date.now() + 91 * 24 * 3600 * 1000)
    .toISOString()
    .slice(0, 10);
  const dateOk =
    /^\d{4}-\d{2}-\d{2}$/.test(booking.date) &&
    booking.date >= todayUtc &&
    booking.date <= maxDate;

  if (
    booking.name.length < 2 ||
    !booking.phone ||
    !VISIT_TYPES.includes(booking.visitType) ||
    !PERIODS.includes(booking.period) ||
    !dateOk
  ) {
    return json({ ok: false, reason: "validation" }, 400);
  }

  const message = buildBookingMessage(booking);
  const sends = [];
  let configured = false;

  // 1) GREEN-API: الرقم المرتبط يبعت لنفسه تنبيه الحجز على واتساب.
  const greenId = clean(env && env.GREEN_API_ID_INSTANCE, 30);
  const greenToken = clean(env && env.GREEN_API_TOKEN, 200);
  if (greenId && greenToken) {
    configured = true;
    const host = (
      clean(env && env.GREEN_API_HOST, 100) || "https://api.green-api.com"
    ).replace(/\/+$/, "");
    // GREEN_API_CHAT_ID يقبل أكثر من رقم واتساب مفصولين بفاصلة.
    const chatIds = (clean(env && env.GREEN_API_CHAT_ID, 200) || BOOKING_WHATSAPP + "@c.us")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => (x.includes("@") ? x : x.replace(/\D/g, "") + "@c.us"));
    for (const chatId of chatIds) {
      sends.push(
        fetch(
          host +
            "/waInstance" +
            encodeURIComponent(greenId) +
            "/sendMessage/" +
            encodeURIComponent(greenToken),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chatId, message }),
          }
        ).then((res) => (res.ok ? "green-api" : null))
      );
    }
  }

  // 2) تيليجرام: تنبيه فوري إضافي لنفس الحجز.
  const tgToken = clean(env && env.TELEGRAM_BOT_TOKEN, 200);
  // TELEGRAM_CHAT_ID يقبل أكثر من مستلم مفصولين بفاصلة.
  const tgChats = clean(env && env.TELEGRAM_CHAT_ID, 200)
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (tgToken && tgChats.length) {
    configured = true;
    for (const tgChat of tgChats) {
      sends.push(
        fetch(
          "https://api.telegram.org/bot" +
            encodeURIComponent(tgToken) +
            "/sendMessage",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: tgChat,
              text: message,
              disable_web_page_preview: true,
            }),
          }
        ).then((res) => (res.ok ? "telegram" : null))
      );
    }
  }

  // 3) CallMeBot بديل واتساب لو اتفعّل.
  const phone = clean(env && env.CALLMEBOT_PHONE, 20);
  const apikey = clean(env && env.CALLMEBOT_APIKEY, 100);
  if (phone && apikey) {
    configured = true;
    const url =
      "https://api.callmebot.com/whatsapp.php?phone=" +
      encodeURIComponent(phone) +
      "&text=" +
      encodeURIComponent(message) +
      "&apikey=" +
      encodeURIComponent(apikey);
    sends.push(
      fetch(url, { method: "GET" }).then((res) =>
        res.ok ? "callmebot" : null
      )
    );
  }

  if (sends.length) {
    const results = await Promise.allSettled(sends);
    const providers = results
      .filter((r) => r.status === "fulfilled" && r.value)
      .map((r) => r.value);
    if (providers.length) {
      return json({ ok: true, mode: "auto", providers });
    }
  }

  return fallback(booking, configured ? "send_failed" : "not_configured");
}
