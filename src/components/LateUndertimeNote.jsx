import { dtrRecordsByDay, monthDtrTotals } from '../utils/dtrMonth';
import { durationText } from '../utils/dtrDay';
import { minutesToLeaveDays } from '../../shared/leaveConversion';

const monthName = month => new Date(`${month}-01T00:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

// The employee's time late and undertime this month, from their own DTR (together they are its
// UNDERTIME column, CSC MC No. 17, s. 2010). HR charges them to vacation leave once the month
// ends, by the CSC table in shared/leaveConversion.js. Also the last month HR charged.
// `records` are the employee's own attendance records; `today` is YYYY-MM-DD.
export default function LateUndertimeNote({ records = [], user, today }) {
  const [year, month] = today.split('-').map(Number);
  const { late, early } = monthDtrTotals(dtrRecordsByDay(records, year, month));
  const total = late + early;
  const last = (user?.tardinessDeductions || []).at(-1);
  return (
    <div className="mt-3 rounded-xl border border-slate-100 bg-slate-50 p-3 text-[10px] font-semibold text-slate-500">
      <div className="grid grid-cols-2 gap-3">
        <p>Late this month<strong className="mt-0.5 block text-sm font-black text-rose-700">{late ? durationText(late) : 'None'}</strong></p>
        <p>Undertime this month<strong className="mt-0.5 block text-sm font-black text-amber-700">{early ? durationText(early) : 'None'}</strong></p>
      </div>
      <p className="mt-2">
        {total
          ? <>Together <b className="text-slate-700">{minutesToLeaveDays(total).toFixed(3)} day</b>, charged to your vacation leave after the month ends.</>
          : 'Nothing to charge to your vacation leave this month.'}
      </p>
      {last && (
        <p className="mt-1">
          Last charged: <b className="text-slate-700">{monthName(last.month)}</b>, {Number(last.days).toFixed(3)} day
          {last.withoutPayDays ? ` (${Number(last.withoutPayDays).toFixed(3)} day without pay)` : ''}.
        </p>
      )}
    </div>
  );
}
