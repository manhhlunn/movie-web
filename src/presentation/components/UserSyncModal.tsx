'use client';

import { useState, useEffect } from 'react';
import {
  User,
  UserCheck,
  X,
  Copy,
  Check,
  LogOut,
  Cloud,
  ShieldAlert,
  Sparkles,
  UploadCloud,
  Loader2,
} from 'lucide-react';
import { getUserId, setUserId } from '@/lib/syncHistory';
import { getLocalHistoryRaw, migrateLocalHistoryToCloud } from '@/lib/userStore';

function generateRandomSyncId(): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let randomPart = '';
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const bytes = new Uint8Array(10);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length; i++) {
      randomPart += chars[bytes[i] % chars.length];
    }
  } else {
    for (let i = 0; i < 10; i++) {
      randomPart += chars[Math.floor(Math.random() * chars.length)];
    }
  }
  return `mp_${randomPart}`;
}

export default function UserSyncModal() {
  const [isOpen, setIsOpen] = useState(false);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [inputId, setInputId] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localCount, setLocalCount] = useState(0);
  const [mergeLocalOnLogin, setMergeLocalOnLogin] = useState(true);
  const [isMigrating, setIsMigrating] = useState(false);
  const [migrateMessage, setMigrateMessage] = useState<string | null>(null);

  useEffect(() => {
    const updateId = () => {
      setCurrentId(getUserId());
      setLocalCount(getLocalHistoryRaw().length);
    };

    updateId();
    window.addEventListener('movie-user-changed', updateId);
    window.addEventListener('movie-history-changed', updateId);
    return () => {
      window.removeEventListener('movie-user-changed', updateId);
      window.removeEventListener('movie-history-changed', updateId);
    };
  }, []);

  const handleOpen = () => {
    setLocalCount(getLocalHistoryRaw().length);
    setMigrateMessage(null);
    setError(null);
    setIsOpen(true);
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inputId.trim();
    if (!trimmed) {
      setError('Vui lòng nhập ID hợp lệ.');
      return;
    }
    if (trimmed.length < 2) {
      setError('ID phải có ít nhất 2 ký tự.');
      return;
    }
    if (trimmed.length > 128) {
      setError('ID không được vượt quá 128 ký tự.');
      return;
    }

    setError(null);
    setUserId(trimmed);
    setCurrentId(trimmed);
    setInputId('');

    if (mergeLocalOnLogin && localCount > 0) {
      setIsMigrating(true);
      const res = await migrateLocalHistoryToCloud(trimmed, false);
      setIsMigrating(false);
      if (res.success && res.syncedCount > 0) {
        setMigrateMessage(`Đã gộp ${res.syncedCount} phim từ máy này lên Cloud!`);
      }
    }

    setIsOpen(false);
  };

  const handleManualMigrate = async () => {
    if (!currentId || localCount === 0 || isMigrating) return;
    setIsMigrating(true);
    setMigrateMessage(null);
    const res = await migrateLocalHistoryToCloud(currentId, false);
    setIsMigrating(false);
    if (res.success) {
      setMigrateMessage(
        res.syncedCount > 0
          ? `Đã đồng bộ thêm ${res.syncedCount} phim từ bộ nhớ máy lên Cloud!`
          : 'Tất cả phim trên máy đã có sẵn trên Cloud (không ghi đè dữ liệu cũ).'
      );
    } else {
      setError('Đồng bộ thất bại. Vui lòng thử lại sau.');
    }
  };

  const handleLogout = () => {
    if (
      confirm(
        'Bạn có muốn đăng xuất khỏi ID này? Sau khi đăng xuất, lịch sử xem sẽ quay lại chế độ lưu trên bộ nhớ máy này.'
      )
    ) {
      setUserId(null);
      setCurrentId(null);
      setMigrateMessage(null);
      setIsOpen(false);
    }
  };

  const handleCopy = () => {
    if (currentId) {
      navigator.clipboard.writeText(currentId);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <>
      {/* Trigger Button on Header */}
      <button
        type="button"
        onClick={handleOpen}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs sm:text-sm font-medium transition-all duration-200 border border-zinc-700/60 bg-zinc-900/80 hover:bg-zinc-800 text-zinc-300 hover:text-white cursor-pointer"
        title={currentId ? `Đang kết nối: ${currentId}` : 'Đăng nhập ID đồng bộ'}
      >
        {currentId ? (
          <>
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            <UserCheck className="w-4 h-4 text-emerald-400" />
            <span className="max-w-[80px] sm:max-w-[120px] truncate font-mono text-emerald-300">
              {currentId}
            </span>
          </>
        ) : (
          <>
            <User className="w-4 h-4 text-zinc-400" />
            <span className="hidden sm:inline">Đăng nhập ID</span>
            <span className="sm:hidden">ID</span>
          </>
        )}
      </button>

      {/* Modal Dialog */}
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          {/* Backdrop */}
          <div
            onClick={() => setIsOpen(false)}
            className="absolute inset-0 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200"
          />

          {/* Modal Card */}
          <div
            className="relative w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl shadow-2xl p-6 overflow-hidden z-10 animate-in fade-in zoom-in-95 duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Close Button */}
            <button
              type="button"
              onClick={() => setIsOpen(false)}
              className="absolute top-4 right-4 p-1.5 text-zinc-400 hover:text-white rounded-lg hover:bg-zinc-800 transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            {/* Modal Header */}
            <div className="flex items-center gap-3 mb-5">
              <div className="w-12 h-12 rounded-xl bg-red-600/20 border border-red-500/30 flex items-center justify-center text-red-500">
                <Cloud className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-lg font-bold text-white">
                  {currentId ? 'Tài Khoản Đồng Bộ' : 'Đăng Nhập Bằng ID'}
                </h3>
                <p className="text-xs text-zinc-400">
                  Lưu lịch sử trực tuyến trên Supabase Cloud
                </p>
              </div>
            </div>

            {/* Notice Banner */}
            <div className="bg-zinc-800/60 border border-zinc-700/50 rounded-xl p-3.5 mb-5 text-xs text-zinc-300 leading-relaxed flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold text-yellow-300">Cơ chế lưu trữ: </span>
                Khi nhập ID, toàn bộ lịch sử xem phim sẽ được lưu{' '}
                <strong>trực tiếp lên Supabase</strong> và không dùng bộ nhớ máy này. Nên chọn ID
                khó đoán (hoặc dùng nút tạo mã ngẫu nhiên) để bảo mật lịch sử riêng tư.
              </div>
            </div>

            {currentId ? (
              /* Already Logged In View */
              <div className="space-y-4">
                <div className="bg-zinc-950/80 border border-zinc-800 rounded-xl p-3.5">
                  <label className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block mb-1">
                    ID hiện tại của bạn
                  </label>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-base font-bold text-emerald-400 truncate">
                      {currentId}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopy}
                      className="flex items-center gap-1 px-2.5 py-1 text-xs rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 transition-colors shrink-0 cursor-pointer"
                    >
                      {copied ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          <span className="text-emerald-400">Đã chép</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Sao chép</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {/* Sync local history to Cloud button */}
                {localCount > 0 && (
                  <div className="bg-blue-950/30 border border-blue-800/50 rounded-xl p-3 flex items-center justify-between gap-3">
                    <div className="text-xs text-blue-200">
                      Tìm thấy <strong>{localCount} phim</strong> lưu cục bộ trên máy này.
                    </div>
                    <button
                      type="button"
                      onClick={handleManualMigrate}
                      disabled={isMigrating}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition-colors shrink-0 disabled:opacity-50 cursor-pointer"
                    >
                      {isMigrating ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <UploadCloud className="w-3.5 h-3.5" />
                      )}
                      <span>Gộp lên Cloud</span>
                    </button>
                  </div>
                )}

                {migrateMessage && (
                  <p className="text-emerald-400 text-xs font-medium">{migrateMessage}</p>
                )}
                {error && <p className="text-red-400 text-xs">{error}</p>}

                {/* Form to change ID */}
                <form onSubmit={handleLogin} className="space-y-3 pt-1">
                  <label className="text-xs text-zinc-400 block">
                    Hoặc chuyển sang một ID khác:
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={inputId}
                      onChange={(e) => {
                        setInputId(e.target.value);
                        setError(null);
                      }}
                      placeholder="Nhập ID mới..."
                      className="flex-1 bg-zinc-950 border border-zinc-700 rounded-xl px-3.5 py-2 text-sm text-white placeholder-zinc-500 outline-none focus:border-red-500 transition-colors font-mono"
                    />
                    <button
                      type="submit"
                      disabled={isMigrating}
                      className="px-4 py-2 bg-zinc-800 hover:bg-zinc-700 text-white rounded-xl text-sm font-semibold transition-colors shrink-0 cursor-pointer"
                    >
                      Đổi ID
                    </button>
                  </div>
                </form>

                <div className="pt-2 border-t border-zinc-800/80 flex items-center justify-between">
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="flex items-center gap-1.5 text-xs text-red-400 hover:text-red-300 transition-colors py-1.5 cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Đăng xuất (Dùng lại bộ nhớ máy)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsOpen(false)}
                    className="px-4 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs font-medium rounded-lg transition-colors cursor-pointer"
                  >
                    Đóng
                  </button>
                </div>
              </div>
            ) : (
              /* Login Form View */
              <form onSubmit={handleLogin} className="space-y-4">
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-xs font-medium text-zinc-300">
                      Nhập ID của bạn
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setInputId(generateRandomSyncId());
                        setError(null);
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-red-400 hover:text-red-300 transition-colors cursor-pointer"
                    >
                      <Sparkles className="w-3 h-3" />
                      <span>Tạo mã ngẫu nhiên</span>
                    </button>
                  </div>
                  <input
                    type="text"
                    autoFocus
                    value={inputId}
                    onChange={(e) => {
                      setInputId(e.target.value);
                      setError(null);
                    }}
                    placeholder="Ví dụ: mp_a7k9x2p4..."
                    className="w-full bg-zinc-950 border border-zinc-700 focus:border-red-500 rounded-xl px-4 py-2.5 text-sm text-white placeholder-zinc-500 outline-none transition-colors font-mono"
                  />
                  {error && <p className="text-red-400 text-xs mt-1.5">{error}</p>}
                  <p className="text-[11px] text-zinc-500 mt-2">
                    Mẹo: Hãy sao chép mã ID này để nhập trên điện thoại/máy tính khác nhằm đồng bộ
                    lịch sử xem phim.
                  </p>
                </div>

                {localCount > 0 && (
                  <label className="flex items-start gap-2.5 p-3 rounded-xl bg-zinc-800/50 border border-zinc-700/50 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={mergeLocalOnLogin}
                      onChange={(e) => setMergeLocalOnLogin(e.target.checked)}
                      className="mt-0.5 accent-red-600 rounded"
                    />
                    <span className="text-xs text-zinc-300 leading-snug">
                      Đồng bộ <strong>{localCount} phim</strong> đang lưu trên máy này lên ID sau
                      khi đăng nhập
                    </span>
                  </label>
                )}

                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setIsOpen(false)}
                    className="px-4 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-sm font-medium rounded-xl transition-colors cursor-pointer"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    disabled={isMigrating}
                    className="inline-flex items-center gap-2 px-6 py-2.5 bg-red-600 hover:bg-red-500 text-white text-sm font-bold rounded-xl transition-colors shadow-lg shadow-red-600/30 disabled:opacity-50 cursor-pointer"
                  >
                    {isMigrating && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>Xác Nhận & Đồng Bộ</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </>
  );
}
