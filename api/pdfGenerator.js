import fs from 'fs';
import path from 'path';
import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { embedSignature, resolveProviderSignature, embedSignatureNameFont, drawProviderSignatureWithName } from './signatureEmbed.js';

export async function generateContractPdf(data, assetsDir = 'assets') {
  const {
    companyName = '„Техно Солюшънс“ ЕООД',
    companyEik = '205891234',
    companyAddress = 'гр. Варна, бул. Княз Борис I № 45, ет. 2',
    companyRepresentative = 'Иван Георгиев Иванов',
    bankName = 'УниКредит Булбанк',
    bankIban = 'BG12 UNCR 7000 1523 4567 89',
    website = 'www.technosolutions.bg',
    contactAddress = 'гр. Варна, бул. Княз Борис I № 45, ет. 2',
    contactEmail = 'office@example.bg',
    contactPhone = '0888 123 456',
    contractDate = '16.10.2026 г.',
    signatureImageBase64 = null,
    providerSignatureBase64 = null,
    includeProviderSignature = false,
    customCommission = null,
    customClausePreset = null
  } = data || {};

  const contractPath = path.join(assetsDir, 'contract_template.pdf');
  const appendixPath = path.join(assetsDir, 'appendix_template.pdf');
  const fontRegularPath = path.join(assetsDir, 'calibri.ttf');
  const fontBoldPath = path.join(assetsDir, 'calibrib.ttf');

  const contractBytes = fs.readFileSync(contractPath);
  const appendixBytes = fs.readFileSync(appendixPath);
  const fontRegularBytes = fs.readFileSync(fontRegularPath);
  const fontBoldBytes = fs.readFileSync(fontBoldPath);

  const pdfDoc = await PDFDocument.load(contractBytes);
  pdfDoc.registerFontkit(fontkit);

  const font = await pdfDoc.embedFont(fontRegularBytes, { subset: true, features: { liga: false, calt: false } });
  const fontBold = await pdfDoc.embedFont(fontBoldBytes, { subset: true, features: { liga: false, calt: false } });

  // Embed merchant signature image (PNG, JPEG, or SVG)
  let sigImage = await embedSignature(pdfDoc, signatureImageBase64);

  // If no custom signature image provided, check fallback
  if (!sigImage) {
    const fallbackSigPath = 'temp_merchant_sig.png';
    if (fs.existsSync(fallbackSigPath)) {
      const fallbackSigBytes = fs.readFileSync(fallbackSigPath);
      sigImage = await embedSignature(pdfDoc, fallbackSigBytes.toString('base64'));
    }
  }

  // Embed provider (IRIS Pay) signature & signature script font when counter-signing from dashboard
  const providerSigImage = await resolveProviderSignature(pdfDoc, assetsDir, {
    providerSignatureBase64,
    includeProviderSignature
  });
  const fontSig = providerSigImage
    ? await embedSignatureNameFont(pdfDoc, assetsDir, font)
    : font;

  const pages = pdfDoc.getPages();

  // ==========================================
  // PAGE 1 (docSheet1)
  // ==========================================
  const p1 = pages[0];
  const p1H = p1.getHeight();
  const fontSize = 11.5;
  const leftX = 70.8;
  const indentX = 106.4;
  const maxX = 527.2;

  // 1. Clean continuous date line (eliminates stray dots and huge gaps)
  p1.drawRectangle({
    x: 70.0,
    y: p1H - 147.0,
    width: 340.0,
    height: 16.0,
    color: rgb(1, 1, 1)
  });

  let curDateX = leftX;
  const dateY = p1H - 142.5;

  const tDnes = 'Днес, ';
  p1.drawText(tDnes, { x: curDateX, y: dateY, size: fontSize, font, color: rgb(0, 0, 0) });
  curDateX += font.widthOfTextAtSize(tDnes, fontSize);

  const cleanDateStr = String(contractDate || '').trim();
  p1.drawText(cleanDateStr, { x: curDateX, y: dateY, size: fontSize, font: fontBold, color: rgb(0, 0, 0) });
  curDateX += fontBold.widthOfTextAtSize(cleanDateStr, fontSize);

  const tBetween = ', в гр. София, между:';
  p1.drawText(tBetween, { x: curDateX, y: dateY, size: fontSize, font, color: rgb(0, 0, 0) });

  // 2. Clean continuous Section 2 merchant paragraph (dynamic wrapping, zero gaps, matching Section 1)
  p1.drawRectangle({
    x: 70.0,
    y: p1H - 376.0,
    width: 458.0,
    height: 88.0,
    color: rgb(1, 1, 1)
  });

function stripPhoneAndEmailFromAddress(addr) {
  if (!addr) return '';
  let clean = String(addr)
    .replace(/(?:Електронна\s+поща|Електронен\s+адрес|Е-мейл|E-mail|Email|Имейл|Мейл)\s*[:\s]*[\w.-]+@[\w.-]+\.[a-z]{2,}/gi, '')
    .replace(/[\w.-]+@[\w.-]+\.[a-z]{2,}/gi, '')
    .replace(/(?:Електронна\s+поща|Електронен\s+адрес|Е-мейл|E-mail|Email|Имейл|Мейл)\s*[:\s]*/gi, '')
    .replace(/(?:Телефон|Тел\.|Тел|GSM|Факс|Fax)\s*[:\s]*(\+?[0-9\s/()-]{6,})/gi, '')
    .replace(/(?:Телефон|Тел\.|Тел|GSM|Факс|Fax)\s*[:\s]*/gi, '')
    .replace(/\s*,\s*,+/g, ',')
    .replace(/\s*;\s*;/g, ';')
    .replace(/^[,\s;.-]+|[,\s;.-]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return clean;
}

  const safeCompName = String(companyName || '„Търговец“').trim();
  const safeCompEik = String(companyEik || '—').trim();
  const safeCompAddr = stripPhoneAndEmailFromAddress(companyAddress || '—');
  const safeCompRep = String(companyRepresentative || '—').trim();

  const chunks = [
    { text: '2. ', isBold: false },
    { text: safeCompName, isBold: true },
    { text: ', регистрирано в ТРРЮЛНЦ към Агенцията по вписванията с ЕИК ', isBold: false },
    { text: safeCompEik, isBold: true },
    { text: ', със седалище, адрес на управление: ', isBold: false },
    { text: safeCompAddr, isBold: true },
    { text: ', представлявано от ', isBold: false },
    { text: safeCompRep, isBold: true },
    { text: ', наричано по-долу за краткост „Търговец“, от друга страна,', isBold: false }
  ];

  const words = [];
  for (const c of chunks) {
    const f = c.isBold ? fontBold : font;
    const parts = c.text.split(/( +)/);
    for (const p of parts) {
      if (!p) continue;
      const w = f.widthOfTextAtSize(p, fontSize);
      words.push({ text: p, isBold: c.isBold, font: f, width: w, isSpace: /^\s+$/.test(p) });
    }
  }

  const lines = [];
  let currentLine = [];
  let currentLineWidth = 0;

  for (const w of words) {
    const lineMax = (lines.length === 0) ? (maxX - indentX) : (maxX - leftX);
    if (w.isSpace && currentLine.length === 0) continue;
    if (currentLineWidth + w.width > lineMax && currentLine.length > 0) {
      while (currentLine.length > 0 && currentLine[currentLine.length - 1].isSpace) {
        currentLineWidth -= currentLine.pop().width;
      }
      lines.push(currentLine);
      currentLine = [];
      currentLineWidth = 0;
      if (w.isSpace) continue;
    }
    currentLine.push(w);
    currentLineWidth += w.width;
  }
  if (currentLine.length > 0) {
    lines.push(currentLine);
  }

  const yBaselines = [301.8, 318.5, 335.5, 352.5, 369.5];

  lines.forEach((line, idx) => {
    const y = p1H - (yBaselines[idx] || (301.8 + idx * 16.8));
    let x = (idx === 0) ? indentX : leftX;
    for (const item of line) {
      p1.drawText(item.text, { x, y, size: fontSize, font: item.font, color: rgb(0, 0, 0) });
      x += item.width;
    }
  });

  // ==========================================
  // PAGE 3 (docSheet3)
  // ==========================================
  const p3 = pages[2];
  const p3H = p3.getHeight();

  // Bank (Baseline raised a tiny notch ~1.2 pt to perfectly level with preceding label)
  p3.drawRectangle({
    x: 252.95,
    y: p3H - 340.5,
    width: 277.05,
    height: 16.0,
    color: rgb(1, 1, 1)
  });
  p3.drawText(String(bankName || ''), {
    x: 258.95,
    y: p3H - 336.8,
    size: 11.5,
    font: font,
    color: rgb(0, 0, 0)
  });

  // IBAN (Baseline raised a tiny notch ~1.2 pt, font: normal unbolded)
  p3.drawRectangle({
    x: 133.73,
    y: p3H - 357.3,
    width: 396.27,
    height: 16.0,
    color: rgb(1, 1, 1)
  });
  p3.drawText(String(bankIban || ''), {
    x: 139.73,
    y: p3H - 353.6,
    size: 11.5,
    font: font,
    color: rgb(0, 0, 0)
  });

  // Website: When website is added, remove "(ако има)" and draw "Сайт: [URL]"
  const cleanSite = String(website || '').trim();
  if (cleanSite && cleanSite !== '—') {
    // Cover "• Сайт(ако има):" from x=105 to line end
    p3.drawRectangle({
      x: 105.0,
      y: p3H - 374.3,
      width: 422.2,
      height: 16.0,
      color: rgb(1, 1, 1)
    });
    p3.drawText('Сайт: ', {
      x: 106.85,
      y: p3H - 370.6,
      size: 11.5,
      font: font,
      color: rgb(0, 0, 0)
    });
    const siteLabelW = font.widthOfTextAtSize('Сайт: ', 11.5);
    p3.drawText(cleanSite, {
      x: 106.85 + siteLabelW,
      y: p3H - 370.6,
      size: 11.5,
      font: font,
      color: rgb(0, 0, 0)
    });
  } else {
    p3.drawRectangle({
      x: 180.24,
      y: p3H - 374.3,
      width: 349.76,
      height: 16.0,
      color: rgb(1, 1, 1)
    });
    p3.drawText('—', {
      x: 186.24,
      y: p3H - 370.6,
      size: 11.5,
      font: font,
      color: rgb(0, 0, 0)
    });
  }

  // ==========================================
  // PAGE 6 (docSheet6)
  // ==========================================
  const p6 = pages[5];
  const p6H = p6.getHeight();

  // Address (Clean phone/email and baseline raised a tiny notch ~1.2 pt)
  const cleanContactAddr = stripPhoneAndEmailFromAddress(contactAddress || companyAddress || '');
  p6.drawRectangle({
    x: 104.45,
    y: p6H - 572.3,
    width: 425.55,
    height: 16.0,
    color: rgb(1, 1, 1)
  });
  p6.drawText(cleanContactAddr, {
    x: 110.45,
    y: p6H - 568.6,
    size: 11.5,
    font: font,
    color: rgb(0, 0, 0)
  });

  // Email (Baseline raised a tiny notch ~1.2 pt)
  p6.drawRectangle({
    x: 103.98,
    y: p6H - 589.1,
    width: 426.02,
    height: 16.0,
    color: rgb(1, 1, 1)
  });
  p6.drawText(String(contactEmail || ''), {
    x: 109.98,
    y: p6H - 585.4,
    size: 11.5,
    font: font,
    color: rgb(0, 0, 0)
  });

  // Phone (Baseline raised a tiny notch ~1.2 pt)
  p6.drawRectangle({
    x: 117.38,
    y: p6H - 605.9,
    width: 412.62,
    height: 16.0,
    color: rgb(1, 1, 1)
  });
  p6.drawText(String(contactPhone || ''), {
    x: 123.38,
    y: p6H - 602.2,
    size: 11.5,
    font: font,
    color: rgb(0, 0, 0)
  });

  // ==========================================
  // PAGE 9 (docSheet9 - Contract Signatures)
  // ==========================================
  const p9 = pages[8];
  const p9H = p9.getHeight();

  // Provider slot ("За Доставчика:") with "Dimitar Hristov" underneath
  if (providerSigImage) {
    drawProviderSignatureWithName(p9, {
      providerSigImage,
      fontSig,
      x: 75.0,
      sigTopY: p9H - 386.0,
      maxWidth: 120,
      maxHeight: 32,
      nameText: 'Dimitar Hristov',
      fontSize: 12.5
    });
  }

  // Merchant Slot 1: Placed directly under "За Търговеца:", strictly without printed name
  if (sigImage) {
    const d1 = sigImage.scaleToFit(145, 24);
    sigImage.draw(p9, {
      x: 368.94,
      y: p9H - 408.0,
      width: d1.width,
      height: d1.height
    });
  }

  // Merchant Slot 2: Provide plenty of space directly under "За Търговеца:" without going to the side
  // Shift Terms receipt clause slightly down so Slot 2 has ample vertical height
  p9.drawRectangle({
    x: 70.0,
    y: p9H - 502.0,
    width: 458.0,
    height: 34.0,
    color: rgb(1, 1, 1)
  });

  // Redraw Terms receipt banner cleanly shifted 12pt lower
  p9.drawText('* Получил съм екземпляр и съм съгласен в отношенията ни да се прилагат Общи условия', {
    x: 70.8,
    y: p9H - 482.7,
    size: 10.0,
    font: fontBold,
    color: rgb(0, 0, 0)
  });
  p9.drawText('на “Айрис Солюшънс“ АД относно използване на Продукт Платежен терминал.', {
    x: 70.8,
    y: p9H - 496.7,
    size: 10.0,
    font: fontBold,
    color: rgb(0, 0, 0)
  });

  // Draw Merchant Signature 2 directly under "За Търговеца:" aligned with Slot 1 & 3, strictly without printed name
  if (sigImage) {
    const d2 = sigImage.scaleToFit(145, 23);
    sigImage.draw(p9, {
      x: 368.94,
      y: p9H - 468.0,
      width: d2.width,
      height: d2.height
    });
  }

  // Merchant Slot 3: Placed directly under "За Търговеца:", strictly without printed name
  if (sigImage) {
    const d3 = sigImage.scaleToFit(145, 24);
    sigImage.draw(p9, {
      x: 368.94,
      y: p9H - 558.0,
      width: d3.width,
      height: d3.height
    });
  }

  // ==========================================
  // PAGE 10 (Appendix 1)
  // ==========================================
  const appDoc = await PDFDocument.load(appendixBytes);
  const [appPage] = await pdfDoc.copyPages(appDoc, [0]);
  pdfDoc.addPage(appPage);

  const p10 = pdfDoc.getPages()[9];
  const p10H = p10.getHeight();

  // If custom commission provided, update line 3 of Appendix 1
  if (customCommission) {
    const cleanComm = String(customCommission).trim();
    // White-out rectangle over line 1 of fee item 3
    p10.drawRectangle({
      x: 74.0,
      y: p10H - 420.0,
      width: 492.0,
      height: 16.5,
      color: rgb(1, 1, 1)
    });

    const part1 = `3. Такса за иницииране на плащане –  ${cleanComm} от стойността на транзакцията, `;
    const part2 = 'платими до 10-то число';

    p10.drawText(part1, {
      x: 76.52,
      y: p10H - 415.37,
      font: fontBold,
      size: 11.0,
      color: rgb(0, 0, 0)
    });

    const wPart1 = fontBold.widthOfTextAtSize(part1, 11.0);
    p10.drawText(part2, {
      x: 76.52 + wPart1,
      y: p10H - 415.37,
      font: font,
      size: 11.0,
      color: rgb(0, 0, 0)
    });
  }

  // Provider slot ("За Доставчика") with "Dimitar Hristov" underneath
  if (providerSigImage) {
    drawProviderSignatureWithName(p10, {
      providerSigImage,
      fontSig,
      x: 96.55,
      sigTopY: p10H - 546.0,
      maxWidth: 120,
      maxHeight: 32,
      nameText: 'Dimitar Hristov',
      fontSize: 12.5
    });
  }

  // Merchant slot: Placed directly under "За Търговеца:", strictly without printed name
  if (sigImage) {
    const dApp = sigImage.scaleToFit(145, 24);
    sigImage.draw(p10, {
      x: 392.65,
      y: p10H - 569.67,
      width: dApp.width,
      height: dApp.height
    });
  }

  if (customClausePreset === 'client_terms_v1') {
    applyClientTermsV1ToPdf(pdfDoc, { font, fontBold, customCommission: customCommission || '0.49%' });
  }

  const pdfBytes = await pdfDoc.save({ useObjectStreams: true });
  return pdfBytes;
}

function drawWrappedTextBlock(page, {
  text,
  boldPrefix = '',
  x,
  startY,
  maxWidth,
  font,
  fontBold,
  size = 9.8,
  lineHeight = 11.8,
  centered = false,
  pageWidth = 595.28
}) {
  if (centered) {
    const f = boldPrefix ? fontBold : font;
    const t = boldPrefix || text;
    const w = f.widthOfTextAtSize(t, size);
    page.drawText(t, { x: (pageWidth - w) / 2, y: startY, size, font: f, color: rgb(0, 0, 0) });
    return startY - lineHeight;
  }

  const tokens = [];
  if (boldPrefix) {
    boldPrefix.split(/(\s+)/).forEach(part => {
      if (part) tokens.push({ text: part, font: fontBold, width: fontBold.widthOfTextAtSize(part, size), isSpace: /^\s+$/.test(part) });
    });
  }
  text.split(/(\s+)/).forEach(part => {
    if (part) tokens.push({ text: part, font, width: font.widthOfTextAtSize(part, size), isSpace: /^\s+$/.test(part) });
  });

  const lines = [];
  let line = [];
  let lineW = 0;
  for (const tok of tokens) {
    if (tok.isSpace && line.length === 0) continue;
    if (lineW + tok.width > maxWidth && line.length > 0) {
      while (line.length > 0 && line[line.length - 1].isSpace) {
        lineW -= line.pop().width;
      }
      lines.push(line);
      line = [];
      lineW = 0;
      if (tok.isSpace) continue;
    }
    line.push(tok);
    lineW += tok.width;
  }
  if (line.length > 0) lines.push(line);

  let y = startY;
  for (const ln of lines) {
    let curX = x;
    for (const item of ln) {
      page.drawText(item.text, { x: curX, y, size, font: item.font, color: rgb(0, 0, 0) });
      curX += item.width;
    }
    y -= lineHeight;
  }
  return y;
}

function applyClientTermsV1ToPdf(pdfDoc, { font, fontBold, customCommission = '0.49%' }) {
  const pages = pdfDoc.getPages();
  const comm = String(customCommission || '0.49%').trim();

  // --- PAGE 4: Чл. 6 (2..10), V. ТАКСИ И КОМИСИОНИ (Чл. 7 (1)-(3)), VI. ПРАВА... (Чл. 8 (1)) ---
  const p4 = pages[3];
  const p4H = p4.getHeight();
  const p4W = p4.getWidth();
  p4.drawRectangle({ x: 55, y: 65, width: p4W - 110, height: p4H - 130, color: rgb(1, 1, 1) });

  let y4 = p4H - 78;
  const p4Blocks = [
    { x: 90, maxWidth: 432, text: '2. Да извърши инсталация и/или други необходими за работата с Продуктите действия:' },
    { x: 90, maxWidth: 432, text: '3. Да заплаща уговорените такси и комисиони съгласно Приложение № 1 към настоящия Договор;' },
    { x: 90, maxWidth: 432, text: '4. Търговецът има право да спре приемането на плащания или да премахне метода IRIS Pay от своя търговски обект, сайт и/или платформа по всяко време и по каквато и да е причина, без предизвестие, без това да представлява нарушение на Договора и без каквито и да е санкции или неустойки;' },
    { x: 90, maxWidth: 432, text: '5. Да не начислява на Клиентите такси или комисиони при плащане чрез Услугата по иницииране на плащане;' },
    { x: 90, maxWidth: 432, text: '6. Да инициира плащания добросъвестно, само срещу реално заявена/предоставена стока или услуга;' },
    { x: 90, maxWidth: 432, text: '7. Преценката дали една рекламация е основателна принадлежи единствено на Търговеца, който предоставя на Доставчика необходимата информация. При уважена от Търговеца рекламация, отказ на Клиента или при злоупотреби, неразрешени плащания и предвидените от закона случаи, Търговецът е длъжен единствено да възстанови заплатените от Клиента суми (освен ако това съгласно ЗПУПС не е задължение на обслужващия сметката Доставчик на платежни услуги) и не дължи извършването на каквито и да е други действия;' },
    { x: 90, maxWidth: 432, text: '8. Да изпълнява указанията и инструкциите на Доставчика във връзка с работата с Продуктите;' },
    { x: 90, maxWidth: 432, text: '9. Да предостави по подходящ начин на своите клиенти информация относно възможността за извършване на плащания чрез Продукта. Информацията по предходното изречение включва обявление на интернет страницата и в мобилното приложение, оперирано от Търговеца' },
    { x: 90, maxWidth: 432, text: '10. При участие в програми за лоялност от Доставчика, да изпълнява условията на съответната програма и да изпълнява указанията на Доставчика във връзка с участието.' },
    { gap: 6 },
    { centered: true, boldPrefix: 'V. ТАКСИ И КОМИСИОНИ', size: 10.5 },
    { gap: 3 },
    { x: 72, maxWidth: 450, boldPrefix: 'Чл. 7. ', text: '(1) За ползването на Услугата, Доставчикът начислява такси и комисиони съгласно Приложение № 1 към настоящия Договор, като таксата се дължи единствено при успешно завършени плащания с „Окончателен статус на плащането“ по смисъла на чл. 1 от Общите условия.' },
    { x: 72, maxWidth: 450, text: '(2) В случай че съответната банка/платежна институция, обслужваща сметката на Клиента или Търговеца, начислява такси за изпълнение на платежни нареждания, които се дължат от получателя на средствата, съответните такси ще бъдат начислени на Търговеца. За избягване на всякакво съмнение, посочените в настоящата алинея такси се дължат на съответната банка/платежна институция, а не на Доставчика.' },
    { x: 72, maxWidth: 450, text: '(3) Търговецът не дължи никакви други такси или допълнителни разходи извън изрично посочените в Приложение № 1 към настоящия Договор, независимо от препратките към Тарифата в чл. 13 и чл. 14 от Общите условия, освен ако Търговецът не се е съгласил изрично писмено за конкретна допълнителна такса.' },
    { gap: 6 },
    { centered: true, boldPrefix: 'VI. ПРАВА ВЪРХУ ИНТЕЛЕКТУАЛНАТА СОБСТВЕНОСТ', size: 10.5 },
    { gap: 3 },
    { x: 72, maxWidth: 450, boldPrefix: 'Чл. 8. ', text: '(1) Страните се съгласяват, че с настоящото Споразумение не се създават или прехвърлят права върху интелектуалната собственост и/или лицензионни права върху' }
  ];

  for (const blk of p4Blocks) {
    if (blk.gap) {
      y4 -= blk.gap;
      continue;
    }
    y4 = drawWrappedTextBlock(p4, {
      ...blk,
      startY: y4,
      font,
      fontBold,
      size: blk.size || 9.3,
      lineHeight: 11.2,
      pageWidth: p4W
    }) - 2.5;
  }

  // --- PAGE 5: Чл. 8 (5) ---
  const p5 = pages[4];
  const p5H = p5.getHeight();
  const p5W = p5.getWidth();
  p5.drawRectangle({ x: 65, y: p5H - 418, width: p5W - 130, height: 74, color: rgb(1, 1, 1) });
  drawWrappedTextBlock(p5, {
    x: 72,
    startY: p5H - 356,
    maxWidth: 452,
    font,
    fontBold,
    size: 9.8,
    lineHeight: 11.8,
    text: '(5) Доставчикът има право да използва логото и наименованието на Търговеца и да го посочва като негов партньор на интернет страницата си, своите софтуерни продукти/платформи и кореспонденция, без да дължи възнаграждение за това. При прекратяване на партньорството и при поискване от страна на Търговеца, Доставчикът е длъжен да преустанови посочването и използването на наименованието и логото му.'
  });

  // --- PAGE 8: Чл. 19 (2) ---
  const p8 = pages[7];
  const p8H = p8.getHeight();
  const p8W = p8.getWidth();
  p8.drawRectangle({ x: 65, y: p8H - 695, width: p8W - 130, height: 112, color: rgb(1, 1, 1) });
  drawWrappedTextBlock(p8, {
    x: 72,
    startY: p8H - 595,
    maxWidth: 452,
    font,
    fontBold,
    size: 9.8,
    lineHeight: 11.8,
    text: '(2) Доставчикът има право да променя Общите условия по ал. 1, като предварително уведомява Търговеца за промените по имейл (на посочения по чл. 12 електронен адрес) най-малко 30 (тридесет) дни преди влизането им в сила. В случай че последният не се съгласи с изменените Общи условия, Доставчикът има право да прекрати едностранно договора, ако предоставянето на Услугите е невъзможно или съществено затруднено без приемането на актуализираните Общи условия от страна на Търговеца.'
  });

  // --- PAGE 10: Приложение № 1 т. 3 ---
  const p10 = pages[9];
  const p10H = p10.getHeight();
  const p10W = p10.getWidth();
  p10.drawRectangle({ x: 70, y: p10H - 465, width: p10W - 100, height: 65, color: rgb(1, 1, 1) });
  drawWrappedTextBlock(p10, {
    x: 76.52,
    startY: p10H - 415.37,
    maxWidth: 448,
    font,
    fontBold,
    size: 10.5,
    lineHeight: 13.0,
    boldPrefix: `3. Такса за иницииране на плащане – ${comm} от стойността на транзакцията, `,
    text: 'дължима само за успешно завършени плащания с „Окончателен статус на плащането“, както е определен в чл. 1 от Общите условия (плащане няма и такса не се дължи при отказ или незавършване в банковото приложение), платими до 10-то число на месеца, следващ месеца на осъществяване.'
  });
}

export { generateContractRoPdf } from './pdfGeneratorRo.js';
export { generateContractPartnerPdf } from './pdfGeneratorPartner.js';

