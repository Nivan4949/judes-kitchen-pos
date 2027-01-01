import React from 'react';
import { useNavigate } from 'react-router-dom';
import WhatsAppShareModal from './WhatsAppShareModal';
import api from '../api/api';
import { Bluetooth, Printer, Share2, X } from 'lucide-react';
import { useBluetoothPrinter } from '../hooks/useBluetoothPrinter';
import { EscPosBuilder } from '../utils/escPosUtil';
import useRestaurantStore from '../store/restaurantStore';

interface ReceiptPreviewProps {
  pending?: boolean;
  order: any;
  onClose: () => void;
}

const ReceiptPreview: React.FC<ReceiptPreviewProps> = ({ order, onClose, pending = false }) => {
  const navigate = useNavigate();
  const [showWhatsAppModal, setShowWhatsAppModal] = React.useState(false);
  const [waStatus, setWaStatus] = React.useState<any>(order?.whatsappStatus || null);
  const [isSending, setIsSending] = React.useState(false);
  const [isPrinting, setIsPrinting] = React.useState(false);
  const { print, device, isConnected } = useBluetoothPrinter();
  
  const { settings, fetchSettings } = useRestaurantStore();

  React.useEffect(() => {
    if (!settings) {
      fetchSettings();
    }
  }, [settings, fetchSettings]);

  if (!order) return null;

    const handleUnifiedPrint = async () => {
      setIsPrinting(true);
      try {
        const useBluetooth = isConnected || !!device;
        if (useBluetooth) {
          await handleBluetoothPrint();
          if (!pending) onClose();
        } else {
          handleSystemPrint();
          if (!pending) onClose();
        }
      } catch (error) {
        console.error('Print logic error:', error);
        handleSystemPrint();
        if (!pending) onClose();
      } finally {
        setIsPrinting(false);
      }
    };

    const handleSystemPrint = () => {
      const printWindow = window.open('', '_blank');
      generateSystemPrintHtml(printWindow);
    };

    const escapeHtml = (value: any): string =>
      String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const generateSystemPrintHtml = (printWindow: Window | null) => {
      if (!printWindow) return;
      
      const itemsHtml = (order.orderItems || []).map((item: any, index: number) => {
        const itemName = escapeHtml(item.product?.name || item.name || 'Product');
        const variantSuffix = item.variant ? ` (${escapeHtml(item.variant)})` : '';
        let modifiersHtml = '';
        if (item.modifiers && Array.isArray(item.modifiers) && item.modifiers.length > 0) {
          modifiersHtml = item.modifiers.map((m: any) => `<div style="font-size: 9px; font-weight: normal; color: #555; padding-left: 5px;">+ ${escapeHtml(m.name)} (+₹${Number(m.price).toFixed(2)})</div>`).join('');
        }
        let notesHtml = '';
        if (item.notes) {
          notesHtml = `<div style="font-size: 9px; font-weight: normal; color: #e65100; padding-left: 5px;">* Note: ${escapeHtml(item.notes)}</div>`;
        }
        return `
        <tr>
          <td style="font-size: 11px; padding: 4px 0; border-bottom: 1px solid #f0f0f0; vertical-align: top;">${item.slNo || index + 1}</td>
          <td style="font-size: 11px; padding: 4px 0; border-bottom: 1px solid #f0f0f0; font-weight: bold; text-transform: uppercase; word-break: break-word; max-width: 120px; vertical-align: top;">
            ${itemName}${variantSuffix}
            ${modifiersHtml}
            ${notesHtml}
          </td>
          <td style="font-size: 11px; padding: 4px 0; border-bottom: 1px solid #f0f0f0; text-align: right; vertical-align: top;">${(Number(item.quantity) || 0).toFixed(0)}</td>
          <td style="font-size: 11px; padding: 4px 0; border-bottom: 1px solid #f0f0f0; text-align: right; padding-right: 8px; vertical-align: top;">${(Number(item.price) || 0).toFixed(2)}</td>
          <td style="font-size: 11px; padding: 4px 0; border-bottom: 1px solid #f0f0f0; text-align: right; padding-right: 8px; vertical-align: top;">${(Number(item.mrp || item.product?.mrp || item.price || 0)).toFixed(0)}</td>
          <td style="font-size: 11px; padding: 4px 0; text-align: right; font-weight: bold; border-bottom: 1px solid #f0f0f0; vertical-align: top;">${(Number(item.total) || 0).toFixed(2)}</td>
        </tr>
        `;
      }).join('');

      const netTotal = Number(order.roundedTotal ?? order.grandTotal) || 0;
      const itemsCount = order.itemsCount || order.orderItems?.length || 1;
      const safeInvoiceNo = escapeHtml(order.invoiceNo);
      const safeStoreName = escapeHtml(settings?.name || "JUDE'S KITCHEN");
      const safeStoreAddress = escapeHtml(settings?.address || "DHOTTAPPANKULAM, SULTHAN BATHERY, WAYANAD");
      const safeStorePhone = escapeHtml(settings?.phone || "+91 89431 21110");
      const safeCustomer = escapeHtml(order.customer?.name || order.customerName || 'Walk-in');
      const safeOrderType = escapeHtml(order.orderType || 'Walk-in');
      const safeOrderNo = escapeHtml(order.orderNo);
      const safeTableName = escapeHtml(order.tableName);
      const safeWaiterName = escapeHtml(order.waiterName);
      const safeUserName = escapeHtml(order.userName || 'Staff');

      printWindow.document.write(`
        <html>
          <head>
            <title>Print Bill - ${safeInvoiceNo}</title>
            <style>
              @page { margin: 0; size: 80mm auto; }
              body { 
                width: 70mm; 
                margin: 0 auto; 
                padding: 5mm; 
                font-family: 'Courier New', Courier, monospace; 
                font-size: 11px;
                color: #000;
                background: #fff;
              }
              .text-center { text-align: center; }
              .text-right { text-align: right; }
              .bold { font-weight: bold; }
              .dashed-border { border-top: 1px dashed #000; margin: 8px 0; }
              table { width: 100%; border-collapse: collapse; margin: 5px 0; }
              th { text-align: left; border-top: 1px dashed #000; border-bottom: 1px dashed #000; padding: 4px 0; font-size: 9px; }
              .total-row { display: flex; justify-content: space-between; margin-bottom: 3px; }
              .savings { font-size: 14px; font-weight: bold; margin: 15px 0; text-align: center; }
              .short-id { font-size: 40px; font-weight: 900; margin: 10px 0; text-align: center; }
              .footer-grid { display: grid; grid-template-columns: 1fr 1fr; font-size: 9px; border-top: 1px dashed #000; padding-top: 5px; }
            </style>
          </head>
          <body>
            <div class="text-center">
              <h1 style="margin: 0; font-size: 18px; font-weight: 900; text-transform: uppercase;">${safeStoreName}</h1>
              <p style="margin: 2px 0; font-size: 10px; line-height: 1.2;">${safeStoreAddress}</p>
              <div style="display: flex; justify-content: space-between; font-size: 9px; margin-top: 5px; font-weight: bold; border-top: 1px dashed #000; border-bottom: 1px dashed #000; padding: 4px 0;">
                <span>FSSAI NO: 21326248000559</span>
                <span>Mob: ${safeStorePhone}</span>
              </div>
              <p style="margin: 4px 0; font-size: 10px; opacity: 0.8;">Date : ${order.createdAt ? new Date(order.createdAt).toLocaleDateString() : new Date().toLocaleDateString()} ${order.createdAt ? new Date(order.createdAt).toLocaleTimeString() : new Date().toLocaleTimeString()}</p>
            </div>
            <div class="dashed-border"></div>
            <div style="margin-bottom: 5px; border-bottom: 1px dashed #000; padding-bottom: 5px;">
              <div class="total-row"><span>Cust : ${safeCustomer}</span></div>
              <div class="total-row"><span>Type : ${safeOrderType}</span></div>
              <div class="total-row"><span>Invoice : ${safeInvoiceNo}</span></div>
              ${order.orderNo ? `<div class="total-row"><span>Order No: ${safeOrderNo}</span></div>` : ''}
              ${order.tableName ? `<div class="total-row"><span>Table : ${safeTableName}</span></div>` : ''}
              ${order.waiterName ? `<div class="total-row"><span>Waiter : ${safeWaiterName}</span></div>` : ''}
            </div>
            <table>
              <thead>
                <tr>
                  <th style="width: 5%; text-align: left;">#</th>
                  <th style="width: 30%; text-align: left;">Description</th>
                  <th style="width: 12%; text-align: right; padding-right: 5px;">Qty</th>
                  <th style="width: 15%; text-align: right; padding-right: 5px;">FRP</th>
                  <th style="width: 15%; text-align: right; padding-right: 5px;">MRP</th>
                  <th style="width: 23%; text-align: right;">Amount</th>
                </tr>
              </thead>
              <tbody>
                ${itemsHtml}
              </tbody>
            </table>

            <div style="margin-top: 5px; border-top: 1px dashed #000; padding-top: 5px;">
              <div class="total-row">
                <span>Total Items : ${itemsCount}</span>
                <span>Total :</span>
                <span class="bold">${(Number(order.subtotal) || 0).toFixed(2)}</span>
              </div>
              <div class="total-row">
                <span>Total Qty : ${(Number(order.totalQty) || 0).toFixed(0)}</span>
                <span>Discount :</span>
                <span>${(Number(order.discount) || 0).toFixed(2)}</span>
              </div>

              ${Number(order.parcelCharge) > 0 ? `
              <div class="total-row">
                <span></span>
                <span>Parcel Charge :</span>
                <span>${Number(order.parcelCharge).toFixed(2)}</span>
              </div>` : ''}
              ${Number(order.deliveryCharge) > 0 ? `
              <div class="total-row">
                <span></span>
                <span>Delivery Charge :</span>
                <span>${Number(order.deliveryCharge).toFixed(2)}</span>
              </div>` : ''}
              <div class="total-row">
                <span></span>
                <span>Return :</span>
                <span>0.00</span>
              </div>
              <div class="total-row" style="margin-top: 5px; border-top: 1px dashed #000; padding-top: 5px;">
                <span></span>
                <span class="bold" style="font-size: 13px;">Net Total :</span>
                <span class="bold" style="font-size: 13px;">${netTotal.toFixed(2)}</span>
              </div>
              <div class="total-row">
                <span></span>
                <span>Tender :</span>
                <span>${(Number(order.amountPaid) || 0).toFixed(2)}</span>
              </div>
              <div class="total-row">
                <span></span>
                <span class="bold">Balance :</span>
                <span class="bold">${(Number(order.balance) || 0).toFixed(2)}</span>
              </div>
            </div>

            <div class="savings" style="font-size: 11px; margin: 5px 0;">YOU SAVED RS.${(Number(order.savings) || 0).toFixed(2)}</div>

            <div class="footer-grid">
              <div>Cash :${order.paymentMode === 'CASH' ? (Number(order.amountPaid) || 0).toFixed(2) : '0.00'}</div>
              <div>Counter : 001</div>
              <div>Card :${order.paymentMode === 'CARD' ? (Number(order.amountPaid) || 0).toFixed(2) : '0.00'}</div>
              <div>User ID :${safeUserName}</div>
              <div>Card Number : 0</div>
              <div>Bill Point :0</div>
              <div>Total Point :0</div>
            </div>

            <div style="margin-top: 5px; text-align: center; font-weight: bold; border-top: 1px solid #000; padding-top: 4px; font-size: 10px;">
               THANK YOU VISIT AGAIN
            </div>

            <script>
              window.onload = () => {
                window.onafterprint = () => window.close();
                window.print();
              };
            </script>
          </body>
        </html>
      `);
      printWindow.document.close();
    };

    const handleBluetoothPrint = async () => {
      try {
        const businessInfo = {
          name: settings?.name || "JUDE'S KITCHEN",
          address: settings?.address || 'DHOTTAPPANKULAM, SULTHAN BATHERY, WAYANAD',
          phone: settings?.phone || '+91 89431 21110',
          gstin: settings?.gstin || '',
          printerSize: settings?.printerSize
        };
        const bytes = EscPosBuilder.generateReceipt(order, businessInfo);
        await print(bytes, 1);
      } catch (error: any) {
        console.error('Bluetooth Print Error:', error);
        alert('Bluetooth Print Failed: ' + error.message);
        handleSystemPrint();
      }
    };

    const handleWhatsAppProceed = async (phone: string) => {
      setIsSending(true);
      try {
        const response = await api.post(`/orders/share-whatsapp`, {
          orderId: order.id,
          phone: phone
        });
        if (response.data?.success) {
          setWaStatus('SENT');
          setShowWhatsAppModal(false);
        } else {
          alert(response.data?.error || 'Failed to send receipt via WhatsApp.');
        }
      } catch (err: any) {
        console.error('WhatsApp Error:', err);
        alert(err.response?.data?.error || 'Failed to send receipt via WhatsApp.');
      } finally {
        setIsSending(false);
      }
    };

    return (
      <div className="fixed inset-0 bg-slate-900/80 backdrop-blur-sm flex items-center justify-center z-[200] p-4 print:p-0 print:bg-white print:relative">
        <div className="bg-white w-full max-w-md rounded-2xl shadow-2xl overflow-hidden flex flex-col h-full max-h-[90vh] md:h-[700px] animate-in slide-in-from-bottom-8 print:shadow-none print:w-full print:h-auto print:rounded-none">
          <div className="p-4 border-b flex justify-between items-center bg-slate-50 print:hidden">
            <h2 className="font-bold text-slate-700">{pending ? 'Bill · Awaiting confirmation' : 'Tax Invoice Preview'}</h2>
            <button disabled={pending} onClick={onClose} className="p-2 hover:bg-slate-200 rounded-full transition-colors">
              <X size={20} className="text-slate-500" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-6 font-mono text-[11px] text-slate-800 print:overflow-visible print:p-4" id="receipt-content">
            <div className="text-center mb-4">
              <h1 className="text-xl font-black uppercase mb-1">{settings?.name || "JUDE'S KITCHEN"}</h1>
              <p className="text-[10px] leading-tight">{settings?.address || 'DHOTTAPPANKULAM, SULTHAN BATHERY, WAYANAD'}</p>
              
              <div className="flex justify-between border-y border-dashed border-slate-300 py-1.5 my-2 text-[9px] font-bold">
                <span className="text-left">FSSAI: 21326248000559</span>
                <span className="text-right whitespace-nowrap">Mob: {settings?.phone || '+91 89431 21110'}</span>
              </div>

              <div className="flex justify-center gap-2 text-[10px] mt-1 opacity-70">
                <span>Date: {order.createdAt ? new Date(order.createdAt).toLocaleDateString() : new Date().toLocaleDateString()}</span>
                <span>Time: {order.createdAt ? new Date(order.createdAt).toLocaleTimeString() : new Date().toLocaleTimeString()}</span>
              </div>
            </div>

            <div className="border-t border-b border-dashed border-slate-300 py-2 mb-4">
              <div className="flex justify-between">
                <span>Cust :</span>
                <span className="font-bold">{order.customer?.name || order.customerName || 'Walk-in'}</span>
              </div>
              <div className="flex justify-between">
                <span>Type :</span>
                <span className="font-bold text-orange-600 uppercase text-[9.5px] tracking-tight">{order.orderType || 'Walk-in'}</span>
              </div>
              {order.tableName && (
                <div className="flex justify-between">
                  <span>Table :</span>
                  <span className="font-bold">{order.tableName}</span>
                </div>
              )}
              {order.waiterName && (
                <div className="flex justify-between">
                  <span>Waiter :</span>
                  <span className="font-bold">{order.waiterName}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span>Invoice :</span>
                <span className="font-bold">{order.invoiceNo}</span>
              </div>
              {order.orderNo && (
                <div className="flex justify-between">
                  <span>Order No :</span>
                  <span className="font-bold">{order.orderNo}</span>
                </div>
              )}
            </div>

            <table className="w-full mb-4 border-collapse">
              <thead>
                <tr className="border-y border-dashed border-slate-300 text-[9px] font-bold">
                  <th className="py-1 text-left w-[5%]">#</th>
                  <th className="py-1 text-left w-[30%]">Description</th>
                  <th className="py-1 text-right w-[12%] pr-2">Qty</th>
                  <th className="py-1 text-right w-[15%] pr-2">FRP</th>
                  <th className="py-1 text-right w-[15%] pr-2">MRP</th>
                  <th className="py-1 text-right w-[23%]">Amount</th>
                </tr>
              </thead>
              <tbody>
                {order.orderItems?.map((item: any, idx: number) => (
                  <tr key={item.id || idx} className="text-[10px] border-b border-slate-50">
                    <td className="py-2 align-top">{item.slNo || idx + 1}</td>
                    <td className="py-2 font-bold uppercase break-words whitespace-normal max-w-[120px] align-top">
                      {item.product?.name || item.name}
                      {item.variant && <span className="text-[9px] text-slate-500 block font-normal">({item.variant})</span>}
                      {item.modifiers && Array.isArray(item.modifiers) && item.modifiers.length > 0 && (
                        <div className="text-[8.5px] text-slate-500 font-normal pl-2">
                          {item.modifiers.map((m: any, mIdx: number) => (
                            <div key={mIdx}>+ {m.name} (+₹{Number(m.price).toFixed(2)})</div>
                          ))}
                        </div>
                      )}
                      {item.notes && <div className="text-[8.5px] text-orange-600 font-normal pl-2">* Note: {item.notes}</div>}
                    </td>
                    <td className="py-2 text-right align-top">{(Number(item.quantity) || 0).toFixed(0)}</td>
                    <td className="py-2 text-right pr-2 align-top">{(Number(item.price) || 0).toFixed(2)}</td>
                    <td className="py-2 text-right pr-2 align-top">{(Number(item.mrp || item.product?.mrp || item.price || 0)).toFixed(0)}</td>
                    <td className="py-2 text-right font-black align-top">{(Number(item.total) || 0).toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="border-t border-dashed border-slate-300 pt-3 space-y-1">
              <div className="flex justify-between flex-wrap">
                 <div className="flex flex-col gap-1">
                   <span>Total Items : {order.itemsCount || order.orderItems?.length || 1}</span>
                   <span>Total Qty : {(Number(order.totalQty) || 0).toFixed(0)}</span>
                 </div>
                 <div className="flex gap-4 text-right">
                    <div className="flex flex-col gap-1 text-slate-500">
                      <p>Total :</p>
                      <p>Discount :</p>
                      {Number(order.parcelCharge) > 0 && <p>Parcel Charge :</p>}
                      {Number(order.deliveryCharge) > 0 && <p>Delivery Charge :</p>}
                      <p>Return :</p>
                    </div>
                    <div className="flex flex-col gap-1 font-bold">
                      <p>{(Number(order.subtotal) || 0).toFixed(2)}</p>
                      <p>{(Number(order.discount) || 0).toFixed(2)}</p>
                      {Number(order.parcelCharge) > 0 && <p>{Number(order.parcelCharge).toFixed(2)}</p>}
                      {Number(order.deliveryCharge) > 0 && <p>{Number(order.deliveryCharge).toFixed(2)}</p>}
                      <p>0.00</p>
                    </div>
                 </div>
              </div>

              <div className="flex justify-between items-center py-2 border-y border-dashed border-slate-300 mt-2">
                 <span className="text-base font-black">Net Total :</span>
                 <span className="text-base font-black">₹{(Number(order.roundedTotal ?? order.grandTotal) || 0).toFixed(2)}</span>
              </div>

              <div className="flex justify-between pt-1">
                 <span>Tender :</span>
                 <span>₹{(Number(order.amountPaid) || 0).toFixed(2)}</span>
              </div>
              <div className="flex justify-between font-bold">
                 <span>Balance :</span>
                 <span>₹{(Number(order.balance) || 0).toFixed(2)}</span>
              </div>
            </div>

            <div className="mt-4 text-center">
               <p className="text-sm font-black">YOU SAVED RS.{(Number(order.savings) || 0).toFixed(2)}</p>
            </div>

            <div className="grid grid-cols-2 gap-x-6 gap-y-0.5 py-2 text-[9px] text-slate-600">
              <div className="flex justify-between"><span>Cash:</span><span>{(order.paymentMode === 'CASH' ? Number(order.amountPaid) || 0 : 0).toFixed(2)}</span></div>
              <div className="flex justify-between"><span>Counter:</span><span>001</span></div>
              <div className="flex justify-between"><span>Card:</span><span>{(order.paymentMode === 'CARD' ? Number(order.amountPaid) || 0 : 0).toFixed(2)}</span></div>
              <div className="flex justify-between"><span>User ID:</span><span>{order.userName || 'Staff'}</span></div>
              <div className="flex justify-between"><span>Card No:</span><span>0</span></div>
              <div className="flex justify-between"><span>Bill Pt:</span><span>0</span></div>
              <div className="flex justify-between"><span>Total Pt:</span><span>0</span></div>
            </div>

            <div className="mt-3 text-center border-t border-slate-900 pt-2 font-bold text-xs uppercase">
              THANK YOU VISIT AGAIN
            </div>
          </div>

          <div className="p-6 bg-white border-t flex flex-col gap-4 print:hidden">
            <div className="flex gap-4">
              <button 
                onClick={() => setShowWhatsAppModal(true)}
                disabled={pending || isSending}
                className="flex-1 bg-slate-100 text-slate-700 py-3 rounded-xl font-bold flex items-center justify-center gap-2 hover:bg-slate-200 transition-all disabled:opacity-50"
              >
                <Share2 size={18} className="text-slate-500" />
                <span>WhatsApp</span>
              </button>
              
              <button 
                onClick={handleUnifiedPrint}
                disabled={isPrinting}
                className="flex-[2] bg-slate-900 text-white py-3 rounded-xl font-black text-lg flex items-center justify-center gap-3 hover:scale-[1.02] active:scale-95 transition-all shadow-xl disabled:opacity-70"
              >
                {isPrinting ? (
                  <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <Printer size={22} />
                )}
                <span>PRINT BILL</span>
              </button>
            </div>
          </div>
        </div>

        {showWhatsAppModal && (
          <WhatsAppShareModal 
            onClose={() => setShowWhatsAppModal(false)}
            onProceed={handleWhatsAppProceed}
            isSending={isSending}
          />
        )}
      </div>
    );
};

export default ReceiptPreview;
