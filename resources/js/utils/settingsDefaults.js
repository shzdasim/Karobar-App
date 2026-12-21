// Settings defaults shared by the Setting page shell (initial form
// state) and the lazy tab components. Kept out of the tab modules so
// opening Settings does not parse every tab just for these constants
// (Perf Batch 5). Values are verbatim from DocumentSharingSetting /
// PharmacyClinicalSetting, which re-export them for existing importers.

export const DEFAULT_CLOSING_NOTE_EN =
  "Refrigerated, loose, used, or cut-strip medicines are non-returnable.\nReturn or exchange is accepted within 7 days along with the original bill.\nThank you for your cooperation.";

export const DEFAULT_CLOSING_NOTE_UR =
  "فریج میڈیسن، کھلی میڈیسن، استعمال شدہ میڈیسن اور کٹی ہوئی میڈیسن ناقابلِ واپسی ہے۔\nواپسی یا تبدیلی 7 دن کے اندر اصل بل کے ہمراہ ہوگی۔\nآپ کے تعاون کا شکریہ۔";

export const DEFAULT_WHATSAPP_MESSAGE_EN = `*{store_name}*
{store_address}
Tel: {store_phone}
────────────────────
*SALE INVOICE*
Invoice No: *{invoice_no}*
Date: {date}
Customer: {customer_name}
Items: {items}

*Billing Summary*
Invoice Total: *{total}*
Amount Received: {received}
Balance Due (This Invoice): {balance_due}
Total Account Balance Due: *{total_balance}*

*Terms & Return Policy:*
{note}

Please find the official invoice PDF attached for your records.`;

export const DEFAULT_WHATSAPP_MESSAGE_UR = `*{store_name}*
{store_address}
فون نمبر: {store_phone}
────────────────────
*سیل انوائس / بل کی تفصیل*
بل نمبر: *{invoice_no}*
تاریخ: {date}
محترم کسٹمر: {customer_name}
آئٹمز کی تعداد: {items}

*بل کا خلاصہ:*
کل بل: *{total}*
وصول شدہ رقم: {received}
بقایا رقم (موجودہ بل): {balance_due}
کل کھاتہ بقایا: *{total_balance}*

*ضروری ہدایات و شرائط:*
{note}

مکمل بل پی ڈی ایف (PDF) فائل کی صورت میں منسلک ہے۔`;

// Same defaults as .NET (SettingController.ResolveDosageStickerConfig).
export const DEFAULT_STICKER_CONFIG = {
  preset_key: "72x35",
  width_mm: 72,
  height_mm: 35,
  printer_mode: "receipt_roll",
  template: "classic",
  font_scale: "normal",
  font_size_header: 9.0,
  font_size_patient: 8.5,
  font_size_product: 11.0,
  font_size_dosage: 10.5,
  font_size_footer: 8.0,
  font_weight_header: 800,
  font_weight_patient: 700,
  font_weight_product: 900,
  font_weight_dosage: 800,
  font_weight_footer: 700,
  show_shop_name: true,
  show_invoice_meta: true,
  show_patient: true,
  show_quantity: true,
  show_batch: true,
  show_expiry: true,
  show_doctor: false,
  footer_note: "Keep out of reach of children",
  margin_top_mm: 0,
  margin_bottom_mm: 4,
  margin_left_mm: 0,
  margin_right_mm: 0,
  contrast_mode: "high_contrast",
  scale_mode: "auto",
  preferred_printer: "",
};
