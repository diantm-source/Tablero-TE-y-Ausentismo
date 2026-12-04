import * as XLSX from 'xlsx';
import {
  AbsenceRecord,
  AnnualOvertimeRecord,
  AttendanceRecord,
  DepartmentLeader,
  OvertimeRecord,
  PrecalculatedCatalogs,
  WeeklyMatrixRecord,
} from '../types';
import {
  parseWeeklyMatrixWorkbook,
  normalizeDeptKey,
  canonicalizeDepartment,
} from '../services/overtimeParser';
import {
  parseCSVToOvertimeRecords,
  parseCSVToAnnualOvertimeRecords,
  parseCSVToAbsenceRecords,
} from '../services/cloudSync';
import { extractBaseTeLeaderCatalog } from '../services/kpiEngine';
import {
  extractWeekNumber,
  getOperationalMonthByWeek,
  getOperationalMonthNumberByWeek,
  getISOWeekAndYear,
} from '../services/businessRules';

export interface PreIndexRecordOptions {
  department?: string;
  leader?: string;
  date?: string;
  dateOnly?: string;
  startDate?: string;
  endDate?: string;
  fecha?: string;
  isoYear?: number;
  isoWeek?: number;
  weekNumber?: number;
  week?: string;
  monthNumber?: number;
  employeeName?: string;
  employeeId?: string;
  reason?: string;
  absenceType?: string;
  departmentName?: string;
}

/**
 * Normaliza y asigna claves de búsqueda / filtrado O(1) a un registro.
 * Se ejecuta una sola vez al parsear/importar datos, evitando recalcular
 * toLowerCase(), normalize(), y expresiones regulares 42,000+ veces por filtro.
 */
export function preIndexRecord<T extends Record<string, any>>(record: T): T {
  // 1. Clave de semana: 'YYYY-Wxx'
  let weekKey = '';
  const wNum = extractWeekNumber(record.isoWeek || record.weekNumber || record.week || record.weekKey);
  if (wNum) {
    const year = record.isoYear || 2026;
    weekKey = `${year}-W${String(wNum).padStart(2, '0')}`;
  }

  // 2. Clave de mes operativo: 'YYYY-MM' y nombre 'MES'
  // Regla Oficial: El mes operativo se deriva estrictamente de la semana ISO
  let monthKey = '';
  let opMonthNum = 0;
  if (wNum) {
    opMonthNum = getOperationalMonthNumberByWeek(wNum);
  } else {
    const dateStr = record.fecha || record.startDate || record.date || record.dateOnly || '';
    if (dateStr && /^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
      const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
      const { isoWeek } = getISOWeekAndYear(new Date(y, m - 1, d));
      opMonthNum = getOperationalMonthNumberByWeek(isoWeek);
    }
  }

  const recYear = record.isoYear || 2026;
  if (opMonthNum > 0) {
    monthKey = `${recYear}-${String(opMonthNum).padStart(2, '0')}`;
  } else if (record.monthNumber) {
    monthKey = `${recYear}-${String(record.monthNumber).padStart(2, '0')}`;
  } else {
    const dateStr = record.fecha || record.startDate || record.date || record.dateOnly || '';
    if (dateStr && /^\d{4}-\d{2}/.test(dateStr)) {
      monthKey = dateStr.slice(0, 7);
    }
  }

  // 3. Clave de departamento canónica normalizada
  const rawDept = record.department || record.Departamento || '';
  const deptKey = rawDept ? normalizeDeptKey(canonicalizeDepartment(rawDept)) : '';

  // 4. Clave de líder normalizada
  const rawLeader = record.leader || record.liderArea || record['Líder de área'] || '';
  const leaderKey = rawLeader ? String(rawLeader).trim().toLowerCase() : '';

  // 5. Blob de búsqueda rápida concatenado en minúsculas
  const searchParts: string[] = [];
  if (record.employeeName) searchParts.push(String(record.employeeName).toLowerCase());
  if (record.Nombre) searchParts.push(String(record.Nombre).toLowerCase());
  if (record.colaborador) searchParts.push(String(record.colaborador).toLowerCase());
  if (record.employeeId) searchParts.push(String(record.employeeId).toLowerCase());
  if (record.ID) searchParts.push(String(record.ID).toLowerCase());
  if (rawDept) searchParts.push(String(rawDept).toLowerCase());
  if (record.nickname) searchParts.push(String(record.nickname).toLowerCase());
  if (record.reason) searchParts.push(String(record.reason).toLowerCase());
  if (record.absenceType) searchParts.push(String(record.absenceType).toLowerCase());
  if (record['Tipo de ausentismo']) searchParts.push(String(record['Tipo de ausentismo']).toLowerCase());
  const searchBlob = searchParts.join(' ');

  return {
    ...record,
    weekKey: weekKey || record.weekKey,
    monthKey: monthKey || record.monthKey,
    deptKey: deptKey || record.deptKey,
    leaderKey: leaderKey || record.leaderKey,
    searchBlob: searchBlob || record.searchBlob,
  };
}

/**
 * Pre-calcula los catálogos globales de periodos y líderes
 */
export function buildPrecalculatedCatalogs(
  ot: OvertimeRecord[],
  att: AttendanceRecord[],
  annualOt: AnnualOvertimeRecord[],
  matriz: WeeklyMatrixRecord[],
  absences: AbsenceRecord[],
  activeLeadersCatalog?: DepartmentLeader[],
  deletedDepts?: string[]
): PrecalculatedCatalogs {
  const baseSource = annualOt.length > 0 ? annualOt : ot;
  const rawCatalog = extractBaseTeLeaderCatalog(baseSource, activeLeadersCatalog, deletedDepts);

  const leaderToDepartments: Record<string, string[]> = {};
  rawCatalog.leaderToDepartments.forEach((depts, leader) => {
    leaderToDepartments[leader] = Array.from(depts);
  });

  const departmentToLeader: Record<string, string> = {};
  rawCatalog.departmentToLeaders.forEach((leaders, dept) => {
    const first = Array.from(leaders)[0];
    if (first) departmentToLeader[dept] = first;
  });

  const weeksSet = new Set<string>();
  ot.forEach((r) => r.weekKey && weeksSet.add(r.weekKey));
  att.forEach((r) => r.weekKey && weeksSet.add(r.weekKey));
  annualOt.forEach((r) => r.weekKey && weeksSet.add(r.weekKey));
  matriz.forEach((r) => r.weekKey && weeksSet.add(r.weekKey));
  absences.forEach((r) => r.weekKey && weeksSet.add(r.weekKey));
  const availableWeeks = Array.from(weeksSet).sort().reverse();

  const monthsSet = new Set<string>();
  ot.forEach((r) => r.monthKey && monthsSet.add(r.monthKey));
  att.forEach((r) => r.monthKey && monthsSet.add(r.monthKey));
  annualOt.forEach((r) => r.monthKey && monthsSet.add(r.monthKey));
  matriz.forEach((r) => r.monthKey && monthsSet.add(r.monthKey));
  absences.forEach((r) => r.monthKey && monthsSet.add(r.monthKey));
  const availableMonths = Array.from(monthsSet).sort().reverse();

  let minDate = '';
  let maxDate = '';
  const dateCandidates: string[] = [];
  ot.forEach((r) => r.dateOnly && dateCandidates.push(r.dateOnly));
  att.forEach((r) => r.date && dateCandidates.push(r.date));
  annualOt.forEach((r) => r.fecha && dateCandidates.push(r.fecha));
  absences.forEach((r) => r.startDate && dateCandidates.push(r.startDate));

  if (dateCandidates.length > 0) {
    dateCandidates.sort();
    minDate = dateCandidates[0];
    maxDate = dateCandidates[dateCandidates.length - 1];
  }

  const recordsCount = ot.length + att.length + annualOt.length + matriz.length + absences.length;

  return {
    departmentToLeader,
    leaderToDepartments,
    leadersList: rawCatalog.leadersList,
    departmentsList: rawCatalog.departmentsList,
    availableWeeks,
    availableMonths,
    minDate,
    maxDate,
    recordsCount,
    calculatedAt: new Date().toISOString(),
  };
}

// Mensajes entrantes al Worker
export type WorkerInMessage =
  | {
      id: string;
      action: 'PARSE_WEEKLY_MATRIX';
      payload: {
        arrayBuffer: ArrayBuffer;
        sourceName?: string;
        baseTeRecords?: AnnualOvertimeRecord[];
      };
    }
  | {
      id: string;
      action: 'PARSE_BASE_TE_CSV';
      payload: {
        csvText: string;
        reasonsCatalog?: any[];
      };
    }
  | {
      id: string;
      action: 'PARSE_ABSENCES_CSV';
      payload: {
        csvText: string;
      };
    }
  | {
      id: string;
      action: 'PREINDEX_DATASET';
      payload: {
        overtime?: OvertimeRecord[];
        attendance?: AttendanceRecord[];
        annualOvertime?: AnnualOvertimeRecord[];
        weeklyMatrix?: WeeklyMatrixRecord[];
        absences?: AbsenceRecord[];
        activeLeadersCatalog?: DepartmentLeader[];
        deletedDepts?: string[];
      };
    };

// Mensajes salientes del Worker
export type WorkerOutMessage =
  | {
      id: string;
      success: true;
      data: any;
    }
  | {
      id: string;
      success: false;
      error: string;
    };

if (typeof self !== 'undefined') {
  self.onmessage = async (e: MessageEvent<WorkerInMessage>) => {
    const { id, action, payload } = e.data;

    try {
      switch (action) {
        case 'PARSE_WEEKLY_MATRIX': {
          const { arrayBuffer, sourceName, baseTeRecords } = payload;
          const workbook = XLSX.read(arrayBuffer, { type: 'array', cellStyles: true });
          const result = parseWeeklyMatrixWorkbook(workbook, sourceName, baseTeRecords);

          // Pre-indexar los registros resultantes
          const preindexedMatrix = result.records.map(preIndexRecord);
          const preindexedOvertime = (result.overtimeRecords || []).map(preIndexRecord);

          const outData = {
            records: preindexedMatrix,
            overtimeRecords: preindexedOvertime,
            stats: result.stats,
          };

          self.postMessage({ id, success: true, data: outData });
          break;
        }

        case 'PARSE_BASE_TE_CSV': {
          const { csvText, reasonsCatalog = [] } = payload;
          const annualRecords = parseCSVToAnnualOvertimeRecords(csvText).map(preIndexRecord);
          const overtimeRecords = parseCSVToOvertimeRecords(csvText, 'GoogleSheets_BioTime_TE.csv', reasonsCatalog).map(preIndexRecord);

          self.postMessage({
            id,
            success: true,
            data: { annualRecords, overtimeRecords },
          });
          break;
        }

        case 'PARSE_ABSENCES_CSV': {
          const { csvText } = payload;
          const absences = parseCSVToAbsenceRecords(csvText).map(preIndexRecord);

          self.postMessage({
            id,
            success: true,
            data: { absences },
          });
          break;
        }

        case 'PREINDEX_DATASET': {
          const overtime = (payload.overtime || []).map(preIndexRecord);
          const attendance = (payload.attendance || []).map(preIndexRecord);
          const annualOvertime = (payload.annualOvertime || []).map(preIndexRecord);
          const weeklyMatrix = (payload.weeklyMatrix || []).map(preIndexRecord);
          const absences = (payload.absences || []).map(preIndexRecord);

          const catalogs = buildPrecalculatedCatalogs(
            overtime,
            attendance,
            annualOvertime,
            weeklyMatrix,
            absences,
            payload.activeLeadersCatalog,
            payload.deletedDepts
          );

          self.postMessage({
            id,
            success: true,
            data: {
              overtime,
              attendance,
              annualOvertime,
              weeklyMatrix,
              absences,
              catalogs,
            },
          });
          break;
        }

        default:
          throw new Error(`Acción desconocida en Web Worker: ${(action as any)}`);
      }
    } catch (err: any) {
      self.postMessage({
        id,
        success: false,
        error: err?.message || String(err),
      });
    }
  };
}
