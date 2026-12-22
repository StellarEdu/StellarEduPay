'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const pdfParse = require('pdf-parse');

const receiptPdfService = require('../receiptPdfService');

// pdf-parse is a CommonJS module that exports a function; some versions wrap it.
const parsePdf = typeof pdfParse === 'function' ? pdfParse : pdfParse.default;

const HAUSA_NAME = 'Ɗanladi Ƙofar';
const HAUSA_AMOUNT = '₦25,000';
const HAUSA_LINE = `${HAUSA_NAME} — ${HAUSA_AMOUNT}`;

const ARABIC_NAME = 'محمد عبد الله';
const CYRILLIC_NAME = 'Иван Петров';

function makeTempPdfPath(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-pdf-test-'));
  return path.join(dir, `${prefix}.pdf`);
}

function buildReceiptData(overrides = {}) {
  return {
    receiptNumber: 'RCPT-2024-0001',
    transactionHash: 'a'.repeat(64),
    date: new Date('2024-01-15T10:30:00.000Z'),
    studentName: HAUSA_NAME,
    studentId: 'STU-001',
    schoolName: 'Makarantar Ƙofar Mata',
    amount: HAUSA_AMOUNT,
    currency: 'NGN',
    feeName: 'Tuition Fee',
    paymentMethod: 'Stellar',
    status: 'completed',
    ...overrides,
  };
}

async function generateAndExtract(data) {
  const pdfPath = makeTempPdfPath('receipt');
  try {
    const result = await receiptPdfService.generateReceiptPdf(data, pdfPath);
    const filePath = typeof result === 'string' ? result : pdfPath;
    const buffer = fs.readFileSync(filePath);
    const parsed = await parsePdf(buffer);
    return parsed.text;
  } finally {
    fs.rmSync(path.dirname(pdfPath), { recursive: true, force: true });
  }
}

describe('receiptPdfService Unicode support', () => {
  jest.setTimeout(30000);

  test('renders Hausa hooked letters and the naira sign and round-trips them via text extraction', async () => {
    const text = await generateAndExtract(buildReceiptData());

    expect(text).toContain(HAUSA_LINE);
    expect(text).toContain(HAUSA_NAME);
    expect(text).toContain(HAUSA_AMOUNT);
    expect(text).toContain('Makarantar Ƙofar Mata');
  });

  test('preserves non-Latin (Arabic) names in the extracted text', async () => {
    const text = await generateAndExtract(
      buildReceiptData({ studentName: ARABIC_NAME })
    );

    expect(text).toContain(ARABIC_NAME);
  });

  test('preserves non-Latin (Cyrillic) names in the extracted text', async () => {
    const text = await generateAndExtract(
      buildReceiptData({ studentName: CYRILLIC_NAME })
    );

    expect(text).toContain(CYRILLIC_NAME);
  });

  test('renders supported currency symbols (₦, ₵, ₹, €) without dropping them', async () => {
    const symbols = ['₦', '₵', '₹', '€'];
    for (const symbol of symbols) {
      const amount = `${symbol}25,000`;
      const text = await generateAndExtract(
        buildReceiptData({ amount, currency: 'NGN' })
      );
      expect(text).toContain(amount);
    }
  });
});

describe('email receipt template Unicode support', () => {
  test('renders Hausa letters and the naira sign unchanged', () => {
    const templatePath = path.resolve(
      __dirname,
      '../../templates/receiptEmail.js'
    );

    // The email template may be a function or a module exporting a renderer.
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const templateModule = require(templatePath);
    const render =
      typeof templateModule === 'function'
        ? templateModule
        : templateModule.renderReceiptEmail ||
          templateModule.buildReceiptEmail ||
          templateModule.default;

    expect(typeof render).toBe('function');

    const html = render(buildReceiptData());
    expect(html).toContain(HAUSA_NAME);
    expect(html).toContain(HAUSA_AMOUNT);
    expect(html).toContain('Makarantar Ƙofar Mata');
  });
});