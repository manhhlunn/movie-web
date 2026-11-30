import { NextRequest } from 'next/server';
import {
  handleDeleteHistory,
  handleGetHistory,
  handleOptionsHistory,
  handlePostHistory,
} from '@/lib/historyServer';

export async function OPTIONS() {
  return handleOptionsHistory();
}

/**
 * GET /api/history/user/[id]
 * Lấy lịch sử xem phim theo User ID trực tiếp từ Supabase
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return handleGetHistory(request, id, true);
}

/**
 * POST /api/history/user/[id]
 * Insert / Upsert lịch sử xem phim theo User ID vào Supabase (hỗ trợ cả single và batch `items`)
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return handlePostHistory(request, id, true);
}

/**
 * DELETE /api/history/user/[id]
 * Xóa lịch sử xem phim theo User ID từ Supabase
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return handleDeleteHistory(request, id, true);
}
