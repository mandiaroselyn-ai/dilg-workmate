import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { drawSignature } from './formSignature.js';

// Fills the CSC Form No. 6 template (src/assets/template/csc-form-6-template.pdf) for one leave
// request. Every position below is in PDF points measured from the bottom-left corner of
// the template's page (612 x 792, US Letter), and was taken from the template's own labels
// and lines. To move an answer, change its numbers here, then run
// `node scripts/preview-leave-form.mjs --grid` and open the PDF it writes to check.

const black = rgb(0, 0, 0);
const ANSWER_SIZE = 7.5;
const MIN_ANSWER_SIZE = 5;
const BOX_SIZE = 6.5;

export const LEAVE_FORM_LAYOUT = {
  // 1-5: answers sit in the empty space under or beside each label. Position has little
  // room before "5. SALARY", so a long title wraps onto two lines.
  office: { x: 90, y: 648, maxWidth: 140 },
  lastName: { center: 306.6, y: 648, maxWidth: 82 },
  firstName: { center: 393.1, y: 648, maxWidth: 70 },
  middleName: { center: 470.5, y: 648, maxWidth: 70 },
  filingDate: { x: 152, y: 625.8, maxWidth: 80 },
  position: { x: 290, y: 625.8, maxWidth: 62, lines: 2 },
  salary: { x: 398, y: 625.8, maxWidth: 145 },

  // 6.A: a checkbox left of each type of leave (y = the label's baseline).
  leaveTypeBoxX: 79,
  leaveTypes: {
    vacation: 573.7,
    mandatory: 560,
    sick: 546.3,
    maternity: 532.6,
    paternity: 519,
    specialPrivilege: 505.3,
    soloParent: 491.6,
    study: 477.9,
    vawc: 464.2,
    rehabilitation: 450.6,
    women: 437.2,
    calamity: 422.9,
    adoption: 407.9
  },
  others: { x: 105, y: 381.6, maxWidth: 228 },

  // 6.B: a checkbox left of each option; details go on the option's underline
  // (x = where the underline starts, lineEnd = where it ends).
  detailBoxX: 345.5,
  withinPhilippines: { x: 430.5, y: 561.1, lineEnd: 538.5 },
  abroad: { x: 414.5, y: 547.6, lineEnd: 535.1 },
  inHospital: { x: 451.5, y: 520, lineEnd: 540.2 },
  outPatient: { x: 451.5, y: 506.5, lineEnd: 534.2 },
  womenIllness: { x: 400.3, y: 465.1, lineEnd: 533.5 },
  study: { x: 354.4, y: 423, maxWidth: 185 },
  otherPurpose: { x: 354.4, y: 381.6, maxWidth: 185 },

  // 6.C: on the short lines under the heading and under INCLUSIVE DATES.
  workingDays: { center: 108.2, y: 337.5, maxWidth: 60 },
  inclusiveDates: { x: 95.3, y: 310.1, maxWidth: 238 },

  // 6.D: checkboxes, and the applicant's name over the signature line.
  notRequested: 337,
  requested: 323.5,
  applicantName: { center: 437.3, y: 309.4, maxWidth: 185 },
  // The employee's e-signature (signed in Documents), just over their name on the line.
  applicantSignature: { center: 437.3, bottom: 313, width: 120, height: 22 },

  // 7.A: HR 2's certification of the leave credits: the date on the "As of" line, each figure in
  // the table's Vacation Leave and Sick Leave columns (x = the column's centre) and rows (y = the
  // row's baseline), and the certifying officer's name and position in place of the template's.
  creditsAsOf: { x: 110, y: 252.3, maxWidth: 93 },
  creditColumns: { vacation: 203.6, sick: 275 },
  creditRows: { earned: 228.6, less: 218.9, balance: 209.1 },
  certifier: { center: 202, nameY: 171.7, positionY: 160.8, maxWidth: 212, coverX: 94, coverWidth: 216 },
  // HR 2's signature, just over the certifying officer's name, under the table's last row.
  certifierSignature: { center: 202, bottom: 179, width: 120, height: 24 },

  // 7.B: HR 2's recommendation: a check in the narrow space left of the chosen line (x = the
  // check's left edge, y = the line's baseline), a disapproval's reason after "due to" and on the
  // lines under it, and HR 2's name and position in place of the template's.
  recommendationCheckX: 338.1,
  forApproval: 246.9,
  forDisapproval: 233.4,
  disapprovalReason: [
    { x: 421, y: 234.4, maxWidth: 99 },
    { x: 343, y: 224.6, maxWidth: 178 },
    { x: 343, y: 214.9, maxWidth: 178 },
    { x: 343, y: 205.1, maxWidth: 178 }
  ],
  recommender: { center: 432, nameY: 173.1, positionY: 160.8, maxWidth: 196, coverX: 340, coverWidth: 196 },
  // HR 2's signature, just over the recommending officer's name, under the reason's last line.
  recommenderSignature: { center: 432, bottom: 180.5, width: 120, height: 21 },

  // 7.C/7.D: the Supervisor's signature, just over the approving official's name that the
  // template prints at the bottom (its baseline is y 63.4), under 7.D's last line (y 107.6).
  approverSignature: { center: 309, bottom: 72, width: 150, height: 32 },

  // The "Stamp of Date of Receipt" box at the top right (x 452 to 520, y 718 to 737): the stamp
  // is centred on it and a little larger, as a rubber stamp is, inside the form's border (x 550).
  receiptStamp: { center: 486.2, middle: 727.5, width: 96, height: 34 },
};

// When the office received the leave (CSC Form No. 6's stamp of the date of receipt): the time
// the employee last submitted it in WorkMate, as { date: 'NOV 25, 2026', time: '10:42 AM' } in
// Philippine time; for a leave from before that time was kept, its submission date only (time
// ''). Null for a draft, or a leave with no date.
export const receiptStamp = (request = {}) => {
  if (!request.status || /^draft$/i.test(request.status)) return null;
  const at = request.submittedAt ? new Date(request.submittedAt) : null;
  if (at && !Number.isNaN(at.getTime())) {
    const manila = { timeZone: 'Asia/Manila' };
    return {
      date: at.toLocaleDateString('en-US', { ...manila, month: 'short', day: 'numeric', year: 'numeric' }).toUpperCase(),
      time: at.toLocaleTimeString('en-US', { ...manila, hour: 'numeric', minute: '2-digit' })
    };
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(request.submissionDate || ''));
  if (!day) return null;
  const date = new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])));
  return { date: date.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).toUpperCase(), time: '' };
};

// Where digital signatures show on the form when they are made in WorkMate (see
// utils/digitalIdSigning.js). HR 2's one signature shows at both 7.A and 7.B, as large as the
// space between the table (or 7.B's last line) and the name allows, a little over the name as a
// signature by hand is.
export const leaveHrMarks = () => [
  { type: 'signature', center: LEAVE_FORM_LAYOUT.certifierSignature.center, bottom: 172, width: 130, height: 32 },
  { type: 'signature', center: LEAVE_FORM_LAYOUT.recommenderSignature.center, bottom: 172, width: 130, height: 31 }
];

// The template's 7.C blanks ("_______ days with pay", then "without pay"; x = the blank's centre,
// y = a little over the line) and 7.D's three lines after "DISAPPROVED DUE TO:".
const APPROVED_FOR = { center: 103, withPay: 130.6, withoutPay: 120.9 };
const DISAPPROVED_DUE_TO = [
  { x: 356, y: 130.6, maxWidth: 160 },
  { x: 356, y: 120.9, maxWidth: 178 },
  { x: 356, y: 111.1, maxWidth: 178 }
];
const dayCount = value => String(Math.round(Number(value) * 1000) / 1000);

// The Head's decision and signature (7.C/7.D): approved, the days with pay and without pay (the
// leave's working days, less the days HR 2's certification found the credits do not cover); or
// disapproved, the reason. The signature goes over the approving official's name.
export const leaveHeadMarks = ({ decision, request = {}, reason = '' }) => {
  // From a little over the approving official's name up to under 7.C and 7.D's last lines.
  const marks = [{ type: 'signature', center: LEAVE_FORM_LAYOUT.approverSignature.center, bottom: 66, width: 170, height: 40 }];
  if (decision === 'Approved') {
    const days = Number(request.workingDays) || 0;
    const withoutPay = Math.min(days, Number(request.creditCertification?.withoutPayDays) || 0);
    if (days - withoutPay > 0) marks.push({ type: 'text', text: dayCount(days - withoutPay), center: APPROVED_FOR.center, y: APPROVED_FOR.withPay, size: 7.5, maxWidth: 28 });
    if (withoutPay > 0) marks.push({ type: 'text', text: dayCount(withoutPay), center: APPROVED_FOR.center, y: APPROVED_FOR.withoutPay, size: 7.5, maxWidth: 28 });
  } else if (decision === 'Rejected' && reason.trim()) {
    marks.push({ type: 'paragraph', text: reason.trim(), size: 7, lines: DISAPPROVED_DUE_TO });
  }
  return marks;
};

// The template's sizes for a signatory's name (bold) and position under it.
const SIGNATORY_NAME_SIZE = 8.4;
const SIGNATORY_POSITION_SIZE = 7.65;
// Leave credits as the certification writes them, to three places.
const creditFigure = value => (Number.isFinite(Number(value)) ? Number(value).toFixed(3) : '');

const formatDate = value => {
  if (!value) return '';
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00`);
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleDateString('en-US', { month: 'long', day: '2-digit', year: 'numeric' });
};

// Last, first, and middle name: the profile's own fields when HR filled them in,
// otherwise split from the full name ("Juan A. Dela Cruz, CESO V" -> Dela Cruz / Juan / A.).
export const splitApplicantName = person => {
  if (person?.lastName || person?.firstName) {
    return { last: person.lastName || '', first: person.firstName || '', middle: person.middleName || '' };
  }
  const parts = String(person?.name || '').split(',')[0].trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { last: parts[0] || '', first: '', middle: '' };
  const initialAt = parts.findIndex((part, index) => index > 0 && /^[A-Za-z]\.?$/.test(part));
  if (initialAt > 0 && initialAt < parts.length - 1) {
    return { first: parts.slice(0, initialAt).join(' '), middle: parts[initialAt], last: parts.slice(initialAt + 1).join(' ') };
  }
  return { first: parts.slice(0, -1).join(' '), middle: '', last: parts.at(-1) };
};

// Which 6.A checkbox a leave type belongs to, or null for "Others".
export const leaveTypeKey = value => {
  const type = String(value || '').toLowerCase();
  if (type.includes('vacation')) return 'vacation';
  if (type.includes('mandatory') || type.includes('forced')) return 'mandatory';
  if (type.includes('sick')) return 'sick';
  if (type.includes('maternity')) return 'maternity';
  if (type.includes('paternity')) return 'paternity';
  if (type.includes('special privilege')) return 'specialPrivilege';
  if (type.includes('solo parent')) return 'soloParent';
  if (type.includes('study')) return 'study';
  if (type.includes('vawc')) return 'vawc';
  if (type.includes('rehabilitation')) return 'rehabilitation';
  if (type.includes('women')) return 'women';
  if (type.includes('emergency') || type.includes('calamity')) return 'calamity';
  if (type.includes('adoption')) return 'adoption';
  return null;
};

// The employee's own words in a leave's purpose, without the "Leave Type: …." the app puts
// before them: '' when they wrote none, since the purpose is optional.
export const ownLeavePurpose = purpose => String(purpose || '').replace(/^Leave Type:[^.]*\.\s*/, '').trim();

export async function fillLeaveForm(templateBytes, request = {}, applicant = {}, { grid = false } = {}) {
  const pdf = await PDFDocument.load(templateBytes);
  const page = pdf.getPages()[0];
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const L = LEAVE_FORM_LAYOUT;

  // Writes an answer in its space: on one line, or wrapped onto up to `lines` lines
  // centred on y, shrinking the text (down to 5 pt) only when it still does not fit.
  const write = (value, { x, center, y, maxWidth, lines: maxLines = 1 }, { font = bold } = {}) => {
    const text = String(value ?? '').trim();
    if (!text) return;
    const { size, lines } = fitText(text, font, maxWidth, maxLines);
    const lineHeight = size + 1;
    lines.forEach((line, index) => {
      const width = font.widthOfTextAtSize(line, size);
      const lineY = y + ((lines.length - 1) / 2 - index) * lineHeight;
      page.drawText(line, { x: center === undefined ? x : center - width / 2, y: lineY, size, font, color: black });
    });
  };
  const box = (x, baseline, checked) => {
    const y = baseline - 1;
    page.drawRectangle({ x, y, width: BOX_SIZE, height: BOX_SIZE, borderColor: black, borderWidth: 0.6 });
    if (!checked) return;
    page.drawLine({ start: { x: x + 1.2, y: y + 1.2 }, end: { x: x + BOX_SIZE - 1.2, y: y + BOX_SIZE - 1.2 }, thickness: 0.9, color: black });
    page.drawLine({ start: { x: x + 1.2, y: y + BOX_SIZE - 1.2 }, end: { x: x + BOX_SIZE - 1.2, y: y + 1.2 }, thickness: 0.9, color: black });
  };
  // An answer on a template line such as "Abroad (Specify) ______".
  const writeOnLine = (value, spot) => write(value, { x: spot.x, y: spot.y, maxWidth: spot.lineEnd - spot.x });

  // 1-5
  const name = splitApplicantName(applicant);
  write(applicant.office, L.office);
  write(name.last, L.lastName);
  write(name.first, L.firstName);
  write(name.middle, L.middleName);
  write(formatDate(request.submissionDate || request.dateFiled || request.createdAt), L.filingDate);
  write(applicant.role || applicant.position, L.position);
  write(applicant.salary, L.salary);

  // 6.A
  const typeKey = leaveTypeKey(request.leaveType || request.type);
  Object.entries(L.leaveTypes).forEach(([key, y]) => box(L.leaveTypeBoxX, y, key === typeKey));
  if (!typeKey) write(request.leaveType && request.leaveType !== 'Others' ? request.leaveType : request.detailsSpecify, L.others);

  // 6.B. A reason none of the type's choices fit ("Others" in the request form) goes on the
  // form's "Other purpose" line, and none of the type's boxes is checked.
  const detailsType = String(request.detailsType || '').toLowerCase();
  const details = request.detailsSpecify && request.detailsSpecify !== 'N/A' ? request.detailsSpecify : '';
  const isOtherPurpose = detailsType === 'others';
  const isVacation = typeKey === 'vacation' || typeKey === 'specialPrivilege';
  const vacationPlace = isVacation && !isOtherPurpose;
  const isAbroad = vacationPlace && detailsType.includes('abroad');
  box(L.detailBoxX, L.withinPhilippines.y, vacationPlace && !isAbroad);
  box(L.detailBoxX, L.abroad.y, isAbroad);
  if (vacationPlace) writeOnLine(details, isAbroad ? L.abroad : L.withinPhilippines);
  const sickKind = typeKey === 'sick' && !isOtherPurpose;
  const inHospital = sickKind && detailsType.includes('hospital');
  box(L.detailBoxX, L.inHospital.y, inHospital);
  box(L.detailBoxX, L.outPatient.y, sickKind && !inHospital);
  if (sickKind) writeOnLine(details, inHospital ? L.inHospital : L.outPatient);
  if (typeKey === 'women') writeOnLine(details, L.womenIllness);
  if (typeKey === 'study' && !isOtherPurpose) {
    box(L.detailBoxX, L.study.y, true);
    write(detailsType.includes('bar') ? 'BAR/Board Examination Review' : "Completion of Master's Degree", L.study);
  }
  if (isOtherPurpose || (!isVacation && !['sick', 'women', 'study'].includes(typeKey))) write(details || ownLeavePurpose(request.purpose), L.otherPurpose, { font: regular });

  // 6.C
  const days = Number(request.workingDays) || 0;
  if (days) write(`${days} day${days === 1 ? '' : 's'}`, L.workingDays);
  const start = formatDate(request.startDate);
  const end = request.endDate && request.endDate !== request.startDate ? formatDate(request.endDate) : '';
  write(end ? `${start} - ${end}` : start, L.inclusiveDates);

  // 6.D
  box(L.detailBoxX, L.notRequested, request.commutation !== 'Requested');
  box(L.detailBoxX, L.requested, request.commutation === 'Requested');
  write([name.first, name.middle, name.last].filter(Boolean).join(' ').toUpperCase(), L.applicantName);
  await drawSignature(pdf, page, request.applicantSignature?.image, L.applicantSignature);

  // A signatory's name and position, written over the template's own (covered in white) at the
  // template's sizes, shrinking only when a long name does not fit.
  const writeSignatory = (signer, spot) => {
    if (!signer?.name) return;
    page.drawRectangle({ x: spot.coverX, y: spot.nameY - 1.2, width: spot.coverWidth, height: 8.6, color: rgb(1, 1, 1) });
    page.drawRectangle({ x: spot.coverX, y: spot.positionY - 1.8, width: spot.coverWidth, height: 7.4, color: rgb(1, 1, 1) });
    for (const [text, font, size, y] of [[signer.name.toUpperCase(), bold, SIGNATORY_NAME_SIZE, spot.nameY], [signer.position || '', regular, SIGNATORY_POSITION_SIZE, spot.positionY]]) {
      if (!text) continue;
      let fitted = size;
      while (fitted > MIN_ANSWER_SIZE && font.widthOfTextAtSize(text, fitted) > spot.maxWidth) fitted -= 0.25;
      page.drawText(text, { x: spot.center - font.widthOfTextAtSize(text, fitted) / 2, y, size: fitted, font, color: black });
    }
  };

  // 7.A: the certification of the employee's leave credits, once HR 2 has certified them (or HR 1,
  // on a leave certified when HR 1 still did that step).
  const certification = request.creditCertification;
  if (certification) {
    write(formatDate(certification.asOf), L.creditsAsOf);
    for (const [row, y] of Object.entries(L.creditRows)) {
      write(creditFigure(certification.vacationLeave?.[row]), { center: L.creditColumns.vacation, y, maxWidth: 66 });
      write(creditFigure(certification.sickLeave?.[row]), { center: L.creditColumns.sick, y, maxWidth: 66 });
    }
    writeSignatory(certification.certifiedBy, L.certifier);
    await drawSignature(pdf, page, certification.certifiedBy?.signature, L.certifierSignature);
  }

  // 7.B: HR 2's recommendation, once HR 2 has pre-approved the leave.
  const recommendation = request.recommendation;
  if (recommendation) {
    const y = recommendation.decision === 'approval' ? L.forApproval : L.forDisapproval;
    const x = L.recommendationCheckX;
    page.drawLine({ start: { x, y: y + 2.6 }, end: { x: x + 1.3, y: y + 0.6 }, thickness: 0.9, color: black });
    page.drawLine({ start: { x: x + 1.3, y: y + 0.6 }, end: { x: x + 3.3, y: y + 5.2 }, thickness: 0.9, color: black });
    if (recommendation.decision === 'disapproval') {
      // The reason after "due to", then on the lines under it, word by word.
      const lines = L.disapprovalReason;
      let line = 0;
      let current = '';
      const flush = () => {
        if (current && line < lines.length) write(current, { ...lines[line], maxWidth: lines[line].maxWidth }, { font: regular });
        line += 1;
        current = '';
      };
      for (const word of String(recommendation.reason || '').split(/\s+/).filter(Boolean)) {
        const joined = current ? `${current} ${word}` : word;
        if (current && regular.widthOfTextAtSize(joined, ANSWER_SIZE) > (lines[line]?.maxWidth || 0)) {
          flush();
          current = word;
        } else {
          current = joined;
        }
      }
      flush();
    }
    writeSignatory(recommendation.recommendedBy, L.recommender);
    await drawSignature(pdf, page, recommendation.recommendedBy?.signature, L.recommenderSignature);
  }

  // 7.C/7.D: once the Supervisor approves or disapproves, their signature goes over the
  // approving official's name. Before that the form has no signature.
  if (['Approved', 'Rejected'].includes(request.status)) {
    await drawSignature(pdf, page, request.supervisorSignature || request.signatureData, L.approverSignature);
  }

  // The stamp of the date of receipt, once the leave is submitted (see receiptStamp): a blue
  // rubber-stamp box over the template's dashed box, with RECEIVED, the date, and the time.
  const received = receiptStamp(request);
  if (received) {
    const { center, middle, width, height } = L.receiptStamp;
    const ink = rgb(0.13, 0.24, 0.62);
    const left = center - width / 2;
    const bottom = middle - height / 2;
    page.drawRectangle({ x: left, y: bottom, width, height, color: rgb(1, 1, 1), borderColor: ink, borderWidth: 1.2 });
    page.drawRectangle({ x: left + 2, y: bottom + 2, width: width - 4, height: height - 4, borderColor: ink, borderWidth: 0.5 });
    const line = (text, font, size, y) => {
      let fitted = size;
      while (fitted > 4 && font.widthOfTextAtSize(text, fitted) > width - 10) fitted -= 0.25;
      page.drawText(text, { x: center - font.widthOfTextAtSize(text, fitted) / 2, y, size: fitted, font, color: ink });
    };
    line('RECEIVED', bold, 7.5, bottom + height - 10.5);
    line(received.date, bold, 9.5, bottom + 12.5);
    line([received.time, 'DILG Marinduque'].filter(Boolean).join('  ·  '), regular, 5.5, bottom + 5);
  }

  if (grid) drawGrid(page, regular);
  return pdf.save();
}

// The largest size (7.5 pt down to 5 pt) at which the text fits maxWidth, on one line or,
// when allowed, wrapped at spaces onto up to maxLines lines.
function fitText(text, font, maxWidth, maxLines) {
  for (let size = ANSWER_SIZE; size >= MIN_ANSWER_SIZE; size -= 0.25) {
    if (font.widthOfTextAtSize(text, size) <= maxWidth) return { size, lines: [text] };
    if (maxLines > 1) {
      const lines = [];
      for (const word of text.split(/\s+/)) {
        const joined = lines.length ? `${lines.at(-1)} ${word}` : word;
        if (lines.length && font.widthOfTextAtSize(joined, size) <= maxWidth) lines[lines.length - 1] = joined;
        else lines.push(word);
      }
      if (lines.length <= maxLines && lines.every(line => font.widthOfTextAtSize(line, size) <= maxWidth)) return { size, lines };
    }
  }
  return { size: MIN_ANSWER_SIZE, lines: [text] };
}

// Light gridlines every 10 points, labelled every 50, to read positions off the preview.
export function drawGrid(page, font) {
  const { width, height } = page.getSize();
  const faint = rgb(0.2, 0.5, 1);
  for (let x = 0; x <= width; x += 10) {
    page.drawLine({ start: { x, y: 0 }, end: { x, y: height }, thickness: x % 50 ? 0.1 : 0.35, color: faint, opacity: 0.6 });
    if (x % 50 === 0) page.drawText(String(x), { x: x + 1, y: 3, size: 5, font, color: faint });
  }
  for (let y = 0; y <= height; y += 10) {
    page.drawLine({ start: { x: 0, y }, end: { x: width, y }, thickness: y % 50 ? 0.1 : 0.35, color: faint, opacity: 0.6 });
    if (y % 50 === 0) page.drawText(String(y), { x: 2, y: y + 1, size: 5, font, color: faint });
  }
}
