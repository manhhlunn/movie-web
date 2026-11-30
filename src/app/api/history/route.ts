import { NextRequest } from 'next/server';
import {
  handleDeleteHistory,
  handleGetHistory,
  handleOptionsHistory,
  handlePostHistory,
  type HistoryPayload,
} from '@/lib/historyServer';

export type { HistoryPayload };

export async function OPTIONS() {
  return handleOptionsHistory();
}

export async function GET(request: NextRequest) {
  return handleGetHistory(request, undefined, false);
}

export async function POST(request: NextRequest) {
  return handlePostHistory(request, undefined, false);
}

export async function DELETE(request: NextRequest) {
  return handleDeleteHistory(request, undefined, false);
}
