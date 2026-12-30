import React, { useState, useEffect } from 'react';
import { Key, Plus, Calendar, ShieldCheck, ShieldAlert, Smartphone, Copy, Check } from 'lucide-react';
import api from '../../api/api';

interface LicenseItem {
  id: string;
  key: string;
  maxDevices: number;
  expiryDate: string;
  status: string;
  createdAt?: string;
  _count?: {
    devices?: number;
    users?: number;
  };
}

const LicenseManagement = () => {
    const [licenses, setLicenses] = useState<LicenseItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [showGenModal, setShowGenModal] = useState(false);
    const [genData, setGenData] = useState({ maxDevices: 1, expiryMonths: 12 });
    const [newLicenseKey, setNewLicenseKey] = useState<string | null>(null);
    const [copiedKey, setCopiedKey] = useState<string | null>(null);

    const fetchLicenses = async () => {
        try {
            setError('');
            const response = await api.get('/licenses/all');
            setLicenses(Array.isArray(response.data) ? response.data : []);
        } catch (err: any) {
            console.error('Error fetching licenses:', err);
            setError(err.response?.data?.message || err.response?.data?.error || 'Failed to fetch licenses.');
        } finally {
            setLoading(false);
        }
    };

    const handleCopy = async (key: string) => {
        try {
            await navigator.clipboard.writeText(key);
            setCopiedKey(key);
            setTimeout(() => setCopiedKey(null), 2000);
        } catch {
            alert(`License Key: ${key}`);
        }
    };

    const generateLicense = async (e: React.FormEvent) => {
        e.preventDefault();
        try {
            const payload = {
                maxDevices: Math.max(1, parseInt(String(genData.maxDevices), 10) || 1),
                expiryMonths: Math.max(1, parseInt(String(genData.expiryMonths), 10) || 1),
            };
            const response = await api.post('/licenses/generate', payload);
            const createdKey = response.data?.license?.key || response.data?.key || null;
            if (createdKey) {
                setNewLicenseKey(createdKey);
            }
            setShowGenModal(false);
            fetchLicenses();
        } catch (err: any) {
            alert(err.response?.data?.message || err.response?.data?.error || 'Failed to generate license');
        }
    };

    useEffect(() => {
        fetchLicenses();
    }, []);

    return (
        <div className="p-4 md:p-8 bg-slate-50 min-h-screen">
      <div className="max-w-7xl mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-8 md:mb-10">
          <div>
            <h1 className="text-2xl md:text-3xl font-black text-slate-900 tracking-tight mb-1 md:mb-2">License Engine</h1>
            <p className="text-slate-500 font-medium text-sm md:text-base">Manage subscription keys and device limits.</p>
          </div>
          <button 
            onClick={() => setShowGenModal(true)}
            className="w-full sm:w-auto bg-brand-600 text-white px-6 py-3.5 rounded-2xl font-bold flex items-center justify-center gap-2 shadow-lg shadow-brand-500/20 hover:scale-[1.02] transition-all active:scale-95"
          >
            <Plus size={20} />
            <span className="text-sm md:text-base uppercase tracking-wider">Generate Key</span>
          </button>
        </div>

        {newLicenseKey && (
          <div className="mb-6 bg-emerald-50 border-2 border-emerald-200 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
            <div>
              <p className="text-[10px] font-black uppercase tracking-widest text-emerald-700 mb-1">New License Key Generated</p>
              <p className="font-mono text-xl md:text-2xl font-black text-emerald-950 tracking-wider break-all">{newLicenseKey}</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => handleCopy(newLicenseKey)}
                className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs uppercase tracking-wider flex items-center gap-2 transition-all active:scale-95"
              >
                {copiedKey === newLicenseKey ? <Check size={16} /> : <Copy size={16} />}
                <span>{copiedKey === newLicenseKey ? 'Copied!' : 'Copy Key'}</span>
              </button>
              <button
                onClick={() => setNewLicenseKey(null)}
                className="px-3 py-2.5 bg-white border border-emerald-200 text-emerald-700 rounded-xl font-bold text-xs uppercase tracking-wider hover:bg-emerald-100"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="mb-6 bg-red-50 border border-red-200 text-red-700 p-4 rounded-2xl flex items-center gap-2 text-sm font-bold">
            <ShieldAlert size={18} />
            <span>{error}</span>
          </div>
        )}

        {loading ? (
          <div className="bg-white p-12 rounded-2xl md:rounded-[2.5rem] border border-slate-100 text-center shadow-sm text-slate-400 font-bold">
            Loading licenses...
          </div>
        ) : licenses.length === 0 ? (
          <div className="grid grid-cols-1 gap-6">
            <div className="bg-white p-8 md:p-12 rounded-2xl md:rounded-[2.5rem] border border-slate-100 text-center shadow-sm">
              <Key className="text-slate-200 mx-auto mb-4 w-12 h-12 md:w-16 md:h-16" />
              <h3 className="text-lg md:text-xl font-bold text-slate-800">No Licenses Found</h3>
              <p className="text-slate-500 text-sm md:text-base mb-6">Start by generating your first enterprise license key.</p>
            </div>
          </div>
        ) : (
          <div className="bg-white rounded-2xl md:rounded-[2.5rem] border border-slate-100 shadow-sm overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="bg-slate-50 text-[10px] font-black uppercase tracking-widest text-slate-400 border-b border-slate-100">
                    <th className="px-6 py-4">License Key</th>
                    <th className="px-6 py-4">Status</th>
                    <th className="px-6 py-4">Devices</th>
                    <th className="px-6 py-4">Expiry</th>
                    <th className="px-6 py-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {licenses.map((lic) => {
                    const isExpired = lic.expiryDate ? new Date(lic.expiryDate) < new Date() : false;
                    const isActive = lic.status === 'ACTIVE' && !isExpired;
                    return (
                      <tr key={lic.id} className="hover:bg-slate-50/50 transition-colors">
                        <td className="px-6 py-4 font-mono font-black text-slate-800 text-sm">{lic.key}</td>
                        <td className="px-6 py-4">
                          <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-widest ${
                            isActive ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-red-50 text-red-700 border border-red-200'
                          }`}>
                            {isActive ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />}
                            {isExpired ? 'EXPIRED' : lic.status}
                          </span>
                        </td>
                        <td className="px-6 py-4 text-sm font-bold text-slate-600">
                          <span className="inline-flex items-center gap-1.5">
                            <Smartphone size={14} className="text-slate-400" />
                            {lic._count?.devices ?? 0} / {lic.maxDevices}
                          </span>
                        </td>
                        <td className="px-6 py-4 text-sm font-medium text-slate-600">
                          <span className="inline-flex items-center gap-1.5">
                            <Calendar size={14} className="text-slate-400" />
                            {lic.expiryDate ? new Date(lic.expiryDate).toLocaleDateString() : '-'}
                          </span>
                        </td>
                        <td className="px-6 py-4 text-right">
                          <button
                            onClick={() => handleCopy(lic.key)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg font-bold text-xs transition-all"
                          >
                            {copiedKey === lic.key ? <Check size={14} className="text-emerald-600" /> : <Copy size={14} />}
                            <span>{copiedKey === lic.key ? 'Copied' : 'Copy'}</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {showGenModal && (
        <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-3xl md:rounded-[2.5rem] p-6 md:p-10 w-full max-w-md shadow-2xl animate-in zoom-in-95 duration-200">
            <h2 className="text-xl md:text-2xl font-black mb-6 text-slate-900">Generate License</h2>
            <form onSubmit={generateLicense} className="space-y-5 md:space-y-6">
              <div>
                <label className="block text-[10px] md:text-xs font-black uppercase tracking-widest text-slate-400 mb-2 ml-1">Device Limit</label>
                <input 
                  type="number" 
                  className="w-full bg-slate-50 border border-slate-100 rounded-xl md:rounded-2xl p-3 md:p-4 text-sm md:text-base focus:ring-2 focus:ring-brand-500 outline-none transition-all"
                  value={genData.maxDevices}
                  required
                  min="1"
                  onChange={e => setGenData({...genData, maxDevices: Math.max(1, parseInt(e.target.value, 10) || 1)})}
                />
              </div>
              <div>
                <label className="block text-[10px] md:text-xs font-black uppercase tracking-widest text-slate-400 mb-2 ml-1">Duration (Months)</label>
                <input 
                  type="number" 
                  className="w-full bg-slate-50 border border-slate-100 rounded-xl md:rounded-2xl p-3 md:p-4 text-sm md:text-base focus:ring-2 focus:ring-brand-500 outline-none transition-all"
                  value={genData.expiryMonths}
                  required
                  min="1"
                  onChange={e => setGenData({...genData, expiryMonths: Math.max(1, parseInt(e.target.value, 10) || 1)})}
                />
              </div>
              <div className="flex flex-col sm:flex-row gap-3 pt-2">
                <button type="submit" className="flex-1 bg-brand-600 text-white font-bold py-3.5 rounded-xl md:rounded-2xl active:scale-95 transition-all text-sm md:text-base uppercase tracking-wider">CREATE</button>
                <button type="button" onClick={() => setShowGenModal(false)} className="flex-1 bg-slate-100 text-slate-600 font-bold py-3.5 rounded-xl md:rounded-2xl active:scale-95 transition-all text-sm md:text-base uppercase tracking-wider">CANCEL</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
    );
};

export default LicenseManagement;
