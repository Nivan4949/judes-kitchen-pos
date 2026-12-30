const axios = require('axios');

const DEFAULT_APP_URL = 'https://freshnaad.vercel.app';

function parseConfiguredAppUrl() {
  const raw = process.env.APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null);
  if (!raw) return null;
  try {
    const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    return new URL(withProtocol);
  } catch {
    return null;
  }
}

function isLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function resolvePdfBaseUrl(requestedHost) {
  const configured = parseConfiguredAppUrl();
  const configuredOrigin = configured ? configured.origin : null;

  if (requestedHost && typeof requestedHost === 'string') {
    const trimmed = requestedHost.trim();
    const isSafeHost = trimmed.length > 0 && !/[\s/\\?#@]/.test(trimmed);
    if (isSafeHost) {
      const hostWithoutPort = trimmed.split(':')[0].toLowerCase();
      if (isLocalHostname(hostWithoutPort)) {
        return { baseUrl: `http://${trimmed}`, canAppendBypassToken: false };
      }
      if (configured && trimmed.toLowerCase() === configured.host.toLowerCase()) {
        return { baseUrl: configuredOrigin, canAppendBypassToken: true };
      }
    }
  }

  if (configured) {
    return { baseUrl: configuredOrigin, canAppendBypassToken: true };
  }

  return { baseUrl: DEFAULT_APP_URL, canAppendBypassToken: false };
}

function formatPhone(phone) {
  if (typeof phone !== 'string') return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 10) return null;
  return `91${digits.slice(-10)}`;
}

function getDocumentEndpoint(baseURL) {
  const trimmed = baseURL.trim().replace(/\/+$/, '');
  if (!trimmed.includes('ultramsg.com')) return trimmed;
  if (trimmed.endsWith('/messages/document')) return trimmed;
  if (trimmed.endsWith('/messages/chat')) {
    return trimmed.replace(/\/messages\/chat$/, '/messages/document');
  }
  return `${trimmed}/messages/document`;
}

function buildPdfUrl(path, requestedHost) {
  const { baseUrl, canAppendBypassToken } = resolvePdfBaseUrl(requestedHost);
  let pdfUrl = `${baseUrl.replace(/\/+$/, '')}${path}?t=${Date.now()}`;

  const bypassToken = process.env.VERCEL_BYPASS_TOKEN;
  if (bypassToken && canAppendBypassToken) {
    const separator = pdfUrl.includes('?') ? '&' : '?';
    pdfUrl += `${separator}x-vercel-protection-bypass=${encodeURIComponent(bypassToken)}&x-vercel-set-bypass-cookie=true`;
  }

  return { appURL: baseUrl, pdfUrl };
}

/**
 * WhatsApp Utility to send automated receipts
 * Supports UltraMsg and other generic WhatsApp API instances
 */
const whatsappUtil = {
  /**
   * Helper to format the API URL (ensures endpoint is included)
   */
  getFormattedURL: (apiURL) => {
    if (!apiURL) return null;
    let url = apiURL.trim();
    // UltraMsg typically uses /messages/chat for text messages
    if (!url.includes('/messages/chat') && url.includes('ultramsg.com')) {
      url = url.endsWith('/') ? `${url}messages/chat` : `${url}/messages/chat`;
    }
    return url;
  },

  /**
   * Send a formatted PDF receipt to a customer
   * @param {Object} order - The created order object (with orderItems and product details)
   * @param {string} phone - The customer's 10-digit phone number
   */
  sendReceipt: async (order, phone, requestedHost = null) => {
    const baseURL = process.env.WHATSAPP_API_URL;
    const apiKey = process.env.WHATSAPP_API_KEY;

    if (!baseURL || !apiKey || !phone) {
      console.warn('WhatsApp PDF automation skipped: Missing API URL or Key.');
      return { success: false, error: 'Incomplete Configuration' };
    }

    const formattedPhone = formatPhone(phone);
    if (!formattedPhone) {
      console.warn('WhatsApp PDF automation skipped: Invalid phone number.');
      return { success: false, error: 'Invalid phone number' };
    }

    const { appURL, pdfUrl } = buildPdfUrl(`/api/orders/${order.id}/pdf`, requestedHost);
    const docEndpoint = getDocumentEndpoint(baseURL);

    try {
      console.log(`[WhatsApp] Triggering PDF Delivery to ${formattedPhone} (Invoice: ${order.invoiceNo}, Domain: ${appURL})`);

      // DIAGNOSTIC CHECK: Is the host localhost? (UltraMsg cannot reach localhost)
      if (appURL.includes('localhost') || appURL.includes('127.0.0.1')) {
        console.warn('[WhatsApp] LOCALHOST WARNING: UltraMsg cannot access your laptop to download the PDF. Delivery WILL fail in dev mode.');
      }

      const params = new URLSearchParams();
      params.append('token', apiKey);
      params.append('to', formattedPhone);
      params.append('document', pdfUrl);
      params.append('filename', `Invoice-${order.invoiceNo}.pdf`);
      params.append('caption', `*TAX INVOICE: ${order.invoiceNo}*\nThank you for dining with JUDE'S KITCHEN\nHave a nice day 🤍, visit again..!`);

      const response = await axios.post(docEndpoint, params, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 25000 // Invoices can take time to generate
      });

      console.log(`[WhatsApp] Document API Response:`, JSON.stringify(response.data));
      return { success: true, message: 'PDF Sent Successfully', data: response.data };
    } catch (error) {
      let errorData = error.message;
      if (error.response?.data) {
        errorData = typeof error.response.data === 'object'
          ? JSON.stringify(error.response.data)
          : error.response.data;
      }
      console.error(`[WhatsApp] PDF Delivery Failure:`, errorData);
      return { success: false, error: 'Document API Error', details: errorData };
    }
  },

  /**
   * Send a formatted PDF credit note to a customer
   */
  sendReturnReceipt: async (salesReturn, phone, requestedHost = null) => {
    const baseURL = process.env.WHATSAPP_API_URL;
    const apiKey = process.env.WHATSAPP_API_KEY;

    if (!baseURL || !apiKey || !phone) {
      console.warn('WhatsApp Return PDF skipped: Missing config.');
      return { success: false, error: 'Incomplete Configuration' };
    }

    const formattedPhone = formatPhone(phone);
    if (!formattedPhone) {
      console.warn('WhatsApp Return PDF skipped: Invalid phone number.');
      return { success: false, error: 'Invalid phone number' };
    }

    const { appURL, pdfUrl } = buildPdfUrl(`/api/sales-returns/${salesReturn.id}/pdf`, requestedHost);
    const docEndpoint = getDocumentEndpoint(baseURL);

    try {
      console.log(`[WhatsApp] Triggering Return PDF to ${formattedPhone} (Return: ${salesReturn.returnNo}, Domain: ${appURL})`);

      if (appURL.includes('localhost') || appURL.includes('127.0.0.1')) {
        console.warn('[WhatsApp] LOCALHOST WARNING: UltraMsg cannot access your laptop to download the PDF. Delivery WILL fail in dev mode.');
      }

      const params = new URLSearchParams();
      params.append('token', apiKey);
      params.append('to', formattedPhone);
      params.append('document', pdfUrl);
      params.append('filename', `CreditNote-${salesReturn.returnNo}.pdf`);
      params.append('caption', `*CREDIT NOTE: ${salesReturn.returnNo}*\nAmount added to your digital wallet.`);

      const response = await axios.post(docEndpoint, params, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 20000
      });

      console.log(`[WhatsApp] Return API Response:`, JSON.stringify(response.data));
      return { success: true, message: 'Return PDF Sent' };
    } catch (error) {
      const errorData = error.response?.data ? JSON.stringify(error.response.data) : error.message;
      console.error(`[WhatsApp] Return PDF Failure:`, errorData);
      return { success: false, error: 'Return Document API Error' };
    }
  }
};

module.exports = whatsappUtil;
