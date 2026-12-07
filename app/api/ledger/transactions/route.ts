import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import {
  customer_transactions,
  customers_ledger,
  supplier_transactions,
  suppliers_ledger,
  cash_book,
} from '@/lib/db/schema';
import { getSession } from '@/lib/auth';
import { eq, and } from 'drizzle-orm';
import dayjs from 'dayjs';

async function syncCashBookOnEdit(params: {
  txId: string;
  agencyId: string;
  cashType: 'in' | 'out';
  category: string;
  oldDate: string;
  oldAmount: number;
  oldMethod: string;
  newDate: string;
  newAmount: number;
  newMethod: string;
  description: string;
  createdBy: string;
}) {
  const {
    txId,
    agencyId,
    cashType,
    category,
    oldDate,
    oldAmount,
    oldMethod,
    newDate,
    newAmount,
    newMethod,
    description,
    createdBy,
  } = params;

  const [byId] = await db
    .select()
    .from(cash_book)
    .where(and(eq(cash_book.id, txId), eq(cash_book.agency_id, agencyId)))
    .limit(1);

  if (byId) {
    await db
      .update(cash_book)
      .set({
        date: newDate,
        amount: newAmount,
        method: newMethod,
        description,
      })
      .where(and(eq(cash_book.id, txId), eq(cash_book.agency_id, agencyId)));
    return;
  }

  const [byMatch] = await db
    .select()
    .from(cash_book)
    .where(
      and(
        eq(cash_book.agency_id, agencyId),
        eq(cash_book.type, cashType),
        eq(cash_book.date, oldDate),
        eq(cash_book.amount, oldAmount),
        eq(cash_book.method, oldMethod)
      )
    )
    .limit(1);

  if (byMatch) {
    await db
      .update(cash_book)
      .set({
        date: newDate,
        amount: newAmount,
        method: newMethod,
        description,
      })
      .where(and(eq(cash_book.id, byMatch.id), eq(cash_book.agency_id, agencyId)));
    return;
  }

  await db.insert(cash_book).values({
    id: txId,
    agency_id: agencyId,
    date: newDate,
    opening_balance: 0,
    type: cashType,
    category,
    amount: newAmount,
    method: newMethod,
    description,
    created_by: createdBy,
  });
}

export async function POST(req: Request) {
  try {
    const session = await getSession();
    if (!session || !session.agency_id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const { target, ledger_id, type, amount, method, note, date } = body;

    const numAmount = parseFloat(amount) || 0;
    if (numAmount <= 0) {
      return NextResponse.json({ error: 'رقم درست درج کریں' }, { status: 400 });
    }

    const txDate = date || dayjs().format('YYYY-MM-DD');

    // 1. CUSTOMER TRANSACTION
    if (target === 'customer') {
      const receiptNo = `REC-${Date.now().toString().slice(-6)}-${Math.floor(1000 + Math.random() * 9000)}`;

      const [tx] = await db
        .insert(customer_transactions)
        .values({
          ledger_id,
          agency_id: session.agency_id,
          type: type || 'receive',
          amount: numAmount,
          date: txDate,
          method: method || 'cash',
          note: note || 'Customer payment',
          receipt_no: receiptNo,
        })
        .returning();

      // Update customer ledger total_paid
      const [ledger] = await db
        .select()
        .from(customers_ledger)
        .where(and(eq(customers_ledger.id, ledger_id), eq(customers_ledger.agency_id, session.agency_id)))
        .limit(1);

      if (ledger) {
        const newPaid = (ledger.total_paid || 0) + (type === 'refund' ? -numAmount : numAmount);
        await db
          .update(customers_ledger)
          .set({ total_paid: newPaid })
          .where(eq(customers_ledger.id, ledger_id));
      }

      await db.insert(cash_book).values({
        id: tx.id,
        agency_id: session.agency_id,
        date: txDate,
        opening_balance: 0,
        type: type === 'refund' ? 'out' : 'in',
        category: 'کسٹمر کھاتہ (Customer Ledger)',
        amount: numAmount,
        method: method || 'cash',
        description: `${ledger?.customer_name || 'Customer'} - ${note || 'Customer payment'} (${receiptNo})`,
        created_by: session.email || 'Admin',
      });

      return NextResponse.json({ success: true, transaction: tx, receiptNo });
    }

    // 2. SUPPLIER TRANSACTION
    if (target === 'supplier') {
      const [tx] = await db
        .insert(supplier_transactions)
        .values({
          supplier_id: ledger_id,
          agency_id: session.agency_id,
          type: type || 'pay',
          amount: numAmount,
          date: txDate,
          method: method || 'bank',
          note: note || 'Supplier payment',
        })
        .returning();

      const [supplier] = await db
        .select()
        .from(suppliers_ledger)
        .where(and(eq(suppliers_ledger.id, ledger_id), eq(suppliers_ledger.agency_id, session.agency_id)))
        .limit(1);

      if (supplier) {
        const newPaid = (supplier.total_paid || 0) + numAmount;
        await db
          .update(suppliers_ledger)
          .set({ total_paid: newPaid })
          .where(eq(suppliers_ledger.id, ledger_id));
      }

      await db.insert(cash_book).values({
        id: tx.id,
        agency_id: session.agency_id,
        date: txDate,
        opening_balance: 0,
        type: 'out',
        category: 'سپلائر کھاتہ (Supplier Ledger)',
        amount: numAmount,
        method: method || 'bank',
        description: `${supplier?.supplier_name || 'Supplier'} - ${note || 'Supplier payment'}`,
        created_by: session.email || 'Admin',
      });

      return NextResponse.json({ success: true, transaction: tx });
    }

    return NextResponse.json({ error: 'ہدف درست منتخب کریں (customer یا supplier)' }, { status: 400 });
  } catch (error: any) {
    console.error('Record transaction error:', error);
    return NextResponse.json({ error: 'ٹرانزیکشن ریکارڈ کرنے میں خرابی', details: error.message }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  try {
    const session = await getSession();
    if (!session || !session.agency_id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const { target, transaction_id, amount, method, note, date } = body;

    if (!transaction_id) {
      return NextResponse.json({ error: 'ٹرانزیکشن آئی ڈی لازمی ہے' }, { status: 400 });
    }

    const numAmount = parseFloat(amount) || 0;
    if (numAmount <= 0) {
      return NextResponse.json({ error: 'رقم درست درج کریں' }, { status: 400 });
    }

    if (target === 'customer') {
      const [existingTx] = await db
        .select()
        .from(customer_transactions)
        .where(
          and(
            eq(customer_transactions.id, transaction_id),
            eq(customer_transactions.agency_id, session.agency_id)
          )
        )
        .limit(1);

      if (!existingTx) {
        return NextResponse.json({ error: 'ٹرانزیکشن نہیں ملی' }, { status: 404 });
      }

      const txDate = date || existingTx.date || dayjs().format('YYYY-MM-DD');
      const txMethod = method || existingTx.method || 'cash';
      const txNote = note !== undefined ? note : existingTx.note || 'Customer payment';

      const [updatedTx] = await db
        .update(customer_transactions)
        .set({
          amount: numAmount,
          date: txDate,
          method: txMethod,
          note: txNote,
        })
        .where(
          and(
            eq(customer_transactions.id, transaction_id),
            eq(customer_transactions.agency_id, session.agency_id)
          )
        )
        .returning();

      const [ledger] = await db
        .select()
        .from(customers_ledger)
        .where(
          and(
            eq(customers_ledger.id, existingTx.ledger_id),
            eq(customers_ledger.agency_id, session.agency_id)
          )
        )
        .limit(1);

      if (ledger) {
        const oldEffect = existingTx.type === 'refund' ? -(existingTx.amount || 0) : (existingTx.amount || 0);
        const newEffect = existingTx.type === 'refund' ? -numAmount : numAmount;
        const newPaid = (ledger.total_paid || 0) + (newEffect - oldEffect);

        await db
          .update(customers_ledger)
          .set({ total_paid: newPaid })
          .where(eq(customers_ledger.id, ledger.id));
      }

      await syncCashBookOnEdit({
        txId: existingTx.id,
        agencyId: session.agency_id,
        cashType: existingTx.type === 'refund' ? 'out' : 'in',
        category: 'کسٹمر کھاتہ (Customer Ledger)',
        oldDate: existingTx.date,
        oldAmount: existingTx.amount || 0,
        oldMethod: existingTx.method || 'cash',
        newDate: txDate,
        newAmount: numAmount,
        newMethod: txMethod,
        description: `${ledger?.customer_name || 'Customer'} - ${txNote}${existingTx.receipt_no ? ` (${existingTx.receipt_no})` : ''}`,
        createdBy: session.email || 'Admin',
      });

      return NextResponse.json({ success: true, transaction: updatedTx });
    }

    if (target === 'supplier') {
      const [existingTx] = await db
        .select()
        .from(supplier_transactions)
        .where(
          and(
            eq(supplier_transactions.id, transaction_id),
            eq(supplier_transactions.agency_id, session.agency_id)
          )
        )
        .limit(1);

      if (!existingTx) {
        return NextResponse.json({ error: 'ٹرانزیکشن نہیں ملی' }, { status: 404 });
      }

      const txDate = date || existingTx.date || dayjs().format('YYYY-MM-DD');
      const txMethod = method || existingTx.method || 'bank';
      const txNote = note !== undefined ? note : existingTx.note || 'Supplier payment';

      const [updatedTx] = await db
        .update(supplier_transactions)
        .set({
          amount: numAmount,
          date: txDate,
          method: txMethod,
          note: txNote,
        })
        .where(
          and(
            eq(supplier_transactions.id, transaction_id),
            eq(supplier_transactions.agency_id, session.agency_id)
          )
        )
        .returning();

      const [supplier] = await db
        .select()
        .from(suppliers_ledger)
        .where(
          and(
            eq(suppliers_ledger.id, existingTx.supplier_id),
            eq(suppliers_ledger.agency_id, session.agency_id)
          )
        )
        .limit(1);

      if (supplier) {
        const delta = numAmount - (existingTx.amount || 0);
        const newPaid = (supplier.total_paid || 0) + delta;

        await db
          .update(suppliers_ledger)
          .set({ total_paid: newPaid })
          .where(eq(suppliers_ledger.id, supplier.id));
      }

      await syncCashBookOnEdit({
        txId: existingTx.id,
        agencyId: session.agency_id,
        cashType: 'out',
        category: 'سپلائر کھاتہ (Supplier Ledger)',
        oldDate: existingTx.date,
        oldAmount: existingTx.amount || 0,
        oldMethod: existingTx.method || 'bank',
        newDate: txDate,
        newAmount: numAmount,
        newMethod: txMethod,
        description: `${supplier?.supplier_name || 'Supplier'} - ${txNote}`,
        createdBy: session.email || 'Admin',
      });

      return NextResponse.json({ success: true, transaction: updatedTx });
    }

    return NextResponse.json({ error: 'ہدف درست منتخب کریں (customer یا supplier)' }, { status: 400 });
  } catch (error: any) {
    console.error('Update transaction error:', error);
    return NextResponse.json({ error: 'ٹرانزیکشن اپڈیٹ کرنے میں خرابی', details: error.message }, { status: 500 });
  }
}
