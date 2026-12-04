import React, { useState, useEffect, useMemo, useTransition, useDeferredValue, Suspense } from 'react';
import {
  AbsenceRecord,
  AnnualOvertimeRecord,
  DepartmentLeader,
  GlobalFilterState,
  NavigationSection,
  ReasonCatalogItem,
  ThresholdConfig,
  WeeklyMatrixRecord,
} from './types';
import {
  AppStorage,
  DEFAULT_THRESHOLDS,
  PrecalculatedCatalogs,
  APP_DATA_VERSION,
  STORAGE_KEY_APP_DATA_VERSION,
} from './services/storage';
import { computeKPIs, extractBaseTeLeaderCatalog } from './services/kpiEngine';
import {
  enrichMatrixWithLeaders,
  canonicalizeDepartment,
  normalizeDeptKey,
  buildLatestDepartmentLeaderMap,
  updateRecordsWithLatestLeaders,
} from './services/overtimeParser';
import {
  extractWeekNumber,
  getOperationalMonthDateRange,
  getOperationalMonthNumberByWeek,
} from './services/businessRules';
import { syncRemoteAbsences, syncRemoteAll, syncRemoteMatriz } from './services/cloudSync';
import { sendWorkerTask, buildPrecalculatedCatalogs } from './workers/workerClient';
import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { GlobalFilters } from './components/GlobalFilters';
import { ExecutiveSummaryView } from './components/views/ExecutiveSummaryView';

// Code-splitting / Lazy loading de vistas secundarias pesadas
const OvertimeAnalysisView = React.lazy(() =>
  import('./components/views/OvertimeAnalysisView').then((m) => ({ default: m.OvertimeAnalysisView }))
);
const AttendanceAnalysisView = React.lazy(() =>
  import('./components/views/AttendanceAnalysisView').then((m) => ({ default: m.AttendanceAnalysisView }))
);
const DepartmentsLeadersView = React.lazy(() =>
  import('./components/views/DepartmentsLeadersView').then((m) => ({ default: m.DepartmentsLeadersView }))
);
const FileImportView = React.lazy(() =>
  import('./components/views/FileImportView').then((m) => ({ default: m.FileImportView }))
);
const CatalogsConfigView = React.lazy(() =>
  import('./components/views/CatalogsConfigView').then((m) => ({ default: m.CatalogsConfigView }))
);

const ViewSkeleton = () => (
  <div className="flex flex-col items-center justify-center min-h-[350px] space-y-3 p-8">
    <div className="w-9 h-9 border-3 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
    <p className="text-slate-400 text-xs font-medium">Cargando módulo...</p>
  </div>
);

interface ErrorBoundaryProps {
  children: React.ReactNode;
}
interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}
class ViewErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }
  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('View rendering error caught by ViewErrorBoundary:', error, info);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="p-8 bg-white rounded-2xl border border-slate-200 shadow-sm text-center space-y-3 my-6">
          <div className="w-12 h-12 bg-rose-100 text-rose-600 rounded-full flex items-center justify-center mx-auto text-xl">
            <i className="bi bi-exclamation-triangle-fill"></i>
          </div>
          <h3 className="text-base font-bold text-slate-800">Error al renderizar el módulo</h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            {this.state.error?.message || 'Ocurrió un error inesperado al ajustar el contenedor gráfico.'}
          </p>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false, error: null })}
            className="px-4 py-2 bg-blue-600 text-white text-xs font-bold rounded-lg hover:bg-blue-700 transition-colors shadow-xs cursor-pointer"
          >
            Reintentar vista
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const DEFAULT_FILTERS: GlobalFilterState = {
  companies: [],
  companyPreset: 'ALL',
  departments: [],
  leaders: [],
  weeks: [],
  months: [],
  month: 'ALL',
  isoWeek: 'ALL',
  specificDate: '',
  startDate: '',
  endDate: '',
  overtimeStatus: 'ALL',
  collaboratorType: 'ALL',
  searchTerm: '',
};

export default function App() {
  const [currentSection, setCurrentSection] = useState<NavigationSection>('executive');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [filtersCollapsed, setFiltersCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  // Core Data State
  const [overtimeRecords, setOvertimeRecords] = useState<import('./types').OvertimeRecord[]>([]);
  const [attendanceRecords, setAttendanceRecords] = useState<import('./types').AttendanceRecord[]>([]);
  const [annualOvertimeRecords, setAnnualOvertimeRecords] = useState<AnnualOvertimeRecord[]>([]);
  const [weeklyMatrixRecords, setWeeklyMatrixRecords] = useState<WeeklyMatrixRecord[]>([]);
  const [absenceRecords, setAbsenceRecords] = useState<AbsenceRecord[]>([]);
  const [departmentLeaders, setDepartmentLeaders] = useState<DepartmentLeader[]>([]);
  const [reasonsCatalog, setReasonsCatalog] = useState<ReasonCatalogItem[]>([]);
  const [auditIncidents, setAuditIncidents] = useState<import('./types').AuditIncident[]>([]);
  const [importHistory, setImportHistory] = useState<import('./types').ImportHistoryItem[]>([]);
  const [thresholds, setThresholds] = useState<ThresholdConfig>(DEFAULT_THRESHOLDS);
  const [cachedCatalogs, setCachedCatalogs] = useState<PrecalculatedCatalogs | null>(null);
  const [loading, setLoading] = useState(true);
  const [lastSyncTimestamp, setLastSyncTimestamp] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);

  // Global Filters State con transiciones fluidas no bloqueantes
  const [filters, setFilters] = useState<GlobalFilterState>(DEFAULT_FILTERS);
  const [isPendingFilterTransition, startFilterTransition] = useTransition();
  const deferredFilters = useDeferredValue(filters);

  // Sync state helper: Carga inmediata desde IndexedDB sin red
  const reloadData = async () => {
    try {
      const [
        ot,
        att,
        annualOt,
        matriz,
        absences,
        leaders,
        reasons,
        audit,
        history,
        thresh,
        lastSync,
        storedCatalogs,
      ] = await Promise.all([
        AppStorage.getOvertimeRecords(),
        AppStorage.getAttendanceRecords(),
        AppStorage.getAnnualOvertimeRecords(),
        AppStorage.getWeeklyMatrixRecords(),
        AppStorage.getAbsenceRecords(),
        AppStorage.getDepartmentLeaders(),
        AppStorage.getReasonsCatalog(),
        AppStorage.getAuditIncidents(),
        AppStorage.getImportHistory(),
        AppStorage.getThresholds(),
        AppStorage.getLastSyncTimestamp(),
        AppStorage.getPrecalculatedCatalogs(),
      ]);

      // 1. Unificar y determinar líderes más recientes por área
      const allSourceRecords = [...annualOt, ...ot, ...matriz, ...absences];
      const deptToLatestLeader = buildLatestDepartmentLeaderMap(allSourceRecords as any);

      // Integrar líderes asignados en catálogo de líderes
      for (const l of leaders) {
        if (l.department && l.leaderName && l.leaderName.trim()) {
          const cDept = canonicalizeDepartment(l.department);
          deptToLatestLeader.set(normalizeDeptKey(cDept), l.leaderName.trim());
          deptToLatestLeader.set(cDept, l.leaderName.trim());
        }
      }

      // 2. Actualizar todas las colecciones con departamento canónico y su líder más reciente
      const updatedAnnualOt = updateRecordsWithLatestLeaders(annualOt, deptToLatestLeader);
      const updatedOt = updateRecordsWithLatestLeaders(ot, deptToLatestLeader);
      const enrichedMatriz = updateRecordsWithLatestLeaders(
        enrichMatrixWithLeaders(matriz, updatedAnnualOt),
        deptToLatestLeader
      );
      const updatedAbsences = updateRecordsWithLatestLeaders(absences, deptToLatestLeader);
      const updatedAtt = updateRecordsWithLatestLeaders(att, deptToLatestLeader);

      setOvertimeRecords(updatedOt);
      setAttendanceRecords(updatedAtt);
      setAnnualOvertimeRecords(updatedAnnualOt);
      setWeeklyMatrixRecords(enrichedMatriz);
      setAbsenceRecords(updatedAbsences);
      setDepartmentLeaders(leaders);
      setReasonsCatalog(reasons);
      setAuditIncidents(audit);
      setImportHistory(history);
      setThresholds(thresh);
      if (lastSync) setLastSyncTimestamp(lastSync);

      const currentTotal =
        updatedOt.length +
        updatedAtt.length +
        updatedAnnualOt.length +
        enrichedMatriz.length +
        updatedAbsences.length;

      if (storedCatalogs && storedCatalogs.recordsCount === currentTotal && currentTotal > 0) {
        setCachedCatalogs(storedCatalogs);
      } else if (currentTotal > 0) {
        // Calcular de forma diferida y persistir en IndexedDB
        const calculated = buildPrecalculatedCatalogs(
          updatedOt,
          updatedAtt,
          updatedAnnualOt,
          enrichedMatriz,
          updatedAbsences,
          leaders,
          AppStorage.getDeletedDepartments()
        );
        setCachedCatalogs(calculated);
        AppStorage.savePrecalculatedCatalogs(calculated).catch((err) =>
          console.warn('Error al guardar catálogos precalculados:', err)
        );
      }
    } catch (err) {
      console.error('Error al cargar datos desde IndexedDB:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleSyncCloud = async () => {
    setIsSyncing(true);
    try {
      const [otResult, absResult, matrizResult] = await Promise.allSettled([
        syncRemoteAll(undefined, reasonsCatalog),
        syncRemoteAbsences(),
        syncRemoteMatriz(),
      ]);

      if (matrizResult.status === 'fulfilled') {
        setLastSyncTimestamp(matrizResult.value.syncTime);
      } else {
        console.warn('Error al sincronizar Matriz Semanal desde Sheets:', matrizResult.reason);
      }

      if (otResult.status === 'fulfilled') {
        setLastSyncTimestamp(otResult.value.syncTime);
      } else {
        console.warn('Error al sincronizar Tiempo Extra desde Sheets:', otResult.reason);
      }

      if (absResult.status === 'fulfilled') {
        setLastSyncTimestamp(absResult.value.syncTime);
      } else {
        console.warn('Error al sincronizar Ausentismo desde Sheets:', absResult.reason);
      }

      if (otResult.status === 'rejected' && absResult.status === 'rejected' && matrizResult.status === 'rejected') {
        throw (matrizResult.reason || otResult.reason);
      }

      await reloadData();
    } finally {
      setIsSyncing(false);
    }
  };

  // Arquitectura Cache-First con versionado estricto APP_DATA_VERSION:
  // 1. Si la versión guardada en localStorage no coincide con APP_DATA_VERSION (o no existe),
  //    se limpian las tablas de IndexedDB y se dispara sincronización inmediata desde Google Sheets.
  // 2. Si la versión coincide y hay datos, se cargan de inmediato desde IndexedDB.
  // 3. Si la base está vacía por cualquier motivo, se realiza la descarga inicial.
  useEffect(() => {
    let isMounted = true;
    const initApp = async () => {
      try {
        await AppStorage.init();

        // Control de versión de datos de la aplicación
        let needsVersionSync = false;
        try {
          const storedVersion = localStorage.getItem(STORAGE_KEY_APP_DATA_VERSION);
          if (storedVersion !== APP_DATA_VERSION) {
            console.log(
              `[DataVersion] Versión detectada: "${storedVersion}". Actualizando a "${APP_DATA_VERSION}". Limpiando IndexedDB y sincronizando...`
            );
            await AppStorage.clearAllData();
            localStorage.setItem(STORAGE_KEY_APP_DATA_VERSION, APP_DATA_VERSION);
            needsVersionSync = true;
          }
        } catch (storageErr) {
          console.warn('[DataVersion] Error al verificar localStorage:', storageErr);
        }

        await reloadData();

        // Verificar si la base local está completamente vacía o requiere sincronización por cambio de versión
        const [otCount, attCount, matrizCount] = await Promise.all([
          AppStorage.getOvertimeRecords().then((r) => r.length),
          AppStorage.getAttendanceRecords().then((r) => r.length),
          AppStorage.getWeeklyMatrixRecords().then((r) => r.length),
        ]);

        const isCompletelyEmpty = otCount === 0 && attCount === 0 && matrizCount === 0;
        if ((needsVersionSync || isCompletelyEmpty) && isMounted) {
          handleSyncCloud();
        }
      } catch (err) {
        console.error('Error inicializando aplicación:', err);
      } finally {
        if (isMounted) setLoading(false);
      }
    };
    initApp();

    return () => {
      isMounted = false;
    };
  }, []);

  // Lista oficial estática de empresas
  const availableCompanies = useMemo(() => {
    return ['POLAQUIMIA', 'MLBM', 'BARTELEU', 'POLATECNIA', 'BECARIOS', 'EXTERNOS'];
  }, []);

  // Catálogo relacional Líder de Área <-> Departamentos obtenido de caché en O(1)
  const baseTeCatalog = useMemo(() => {
    if (cachedCatalogs) {
      const leaderToDepartments = new Map<string, Set<string>>();
      Object.entries(cachedCatalogs.leaderToDepartments).forEach(([l, depts]) => {
        leaderToDepartments.set(l, new Set(depts));
      });
      const departmentToLeaders = new Map<string, Set<string>>();
      Object.entries(cachedCatalogs.departmentToLeader).forEach(([d, l]) => {
        departmentToLeaders.set(d, new Set([l]));
      });
      return {
        leaderToDepartments,
        departmentToLeaders,
        leadersList: cachedCatalogs.leadersList,
        departmentsList: cachedCatalogs.departmentsList,
      };
    }
    const baseSource = annualOvertimeRecords.length > 0 ? annualOvertimeRecords : overtimeRecords;
    return extractBaseTeLeaderCatalog(baseSource, departmentLeaders, AppStorage.getDeletedDepartments());
  }, [cachedCatalogs, annualOvertimeRecords, overtimeRecords, departmentLeaders]);

  // Lista única y ordenada alfabéticamente de Líderes de Área
  const availableLeaders = useMemo(() => {
    return baseTeCatalog.leadersList;
  }, [baseTeCatalog.leadersList]);

  // Departamentos reales de Base TE (filtrados en cascada si hay un Líder seleccionado)
  const availableDepartments = useMemo(() => {
    if (filters.leaders.length > 0 && !filters.leaders.includes('ALL')) {
      const depts = new Set<string>();
      for (const l of filters.leaders) {
        const assigned = baseTeCatalog.leaderToDepartments.get(l);
        if (assigned) {
          assigned.forEach((d) => depts.add(d));
        }
      }
      if (depts.size > 0) {
        return Array.from(depts).sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
      }
    }
    return baseTeCatalog.departmentsList;
  }, [baseTeCatalog, filters.leaders]);

  // Semanas disponibles utilizando caché para no recorrer 42,000+ filas en cada render
  const availableWeeks = useMemo(() => {
    if (cachedCatalogs && cachedCatalogs.availableWeeks.length > 0) {
      return cachedCatalogs.availableWeeks;
    }
    const set = new Set<string>();
    overtimeRecords.forEach((r) => {
      set.add(`${r.isoYear}-W${String(r.isoWeek).padStart(2, '0')}`);
    });
    attendanceRecords.forEach((r) => {
      set.add(`${r.isoYear}-W${String(r.isoWeek).padStart(2, '0')}`);
    });
    annualOvertimeRecords.forEach((r) => {
      if (r.isoYear && r.weekNumber) {
        set.add(`${r.isoYear}-W${String(r.weekNumber).padStart(2, '0')}`);
      }
    });
    weeklyMatrixRecords.forEach((r) => {
      if (r.isoYear && r.weekNumber) {
        set.add(`${r.isoYear}-W${String(r.weekNumber).padStart(2, '0')}`);
      }
    });
    absenceRecords.forEach((r) => {
      if (r.isoYear && r.weekNumber) {
        set.add(`${r.isoYear}-W${String(r.weekNumber).padStart(2, '0')}`);
      }
    });
    return Array.from(set).sort().reverse();
  }, [cachedCatalogs, overtimeRecords, attendanceRecords, annualOvertimeRecords, weeklyMatrixRecords, absenceRecords]);

  // Meses disponibles utilizando caché para no recorrer 42,000+ filas en cada render
  const availableMonths = useMemo(() => {
    if (cachedCatalogs && cachedCatalogs.availableMonths.length > 0) {
      return cachedCatalogs.availableMonths;
    }
    const set = new Set<string>();
    const addByWeekOrDate = (isoYear?: number, weekVal?: number | string, fallbackDate?: string, fallbackMonthNum?: number) => {
      const wNum = extractWeekNumber(weekVal);
      const yr = isoYear || (fallbackDate && /^\d{4}/.test(fallbackDate) ? parseInt(fallbackDate.slice(0, 4), 10) : 2026);
      if (wNum) {
        const opMonthNum = getOperationalMonthNumberByWeek(wNum);
        set.add(`${yr}-${String(opMonthNum).padStart(2, '0')}`);
        return;
      }
      if (fallbackMonthNum) {
        set.add(`${yr}-${String(fallbackMonthNum).padStart(2, '0')}`);
        return;
      }
      if (fallbackDate && /^\d{4}-\d{2}/.test(fallbackDate)) {
        set.add(fallbackDate.slice(0, 7));
      }
    };
    overtimeRecords.forEach((r) => addByWeekOrDate(r.isoYear, r.isoWeek || r.weekKey, r.dateOnly));
    attendanceRecords.forEach((r) => addByWeekOrDate(r.isoYear, r.isoWeek || r.weekKey, r.date));
    annualOvertimeRecords.forEach((r) => addByWeekOrDate(r.isoYear, r.weekNumber || r.week, r.fecha, r.monthNumber));
    weeklyMatrixRecords.forEach((r) => addByWeekOrDate(r.isoYear, r.weekNumber || r.week, r.startDate, r.monthNumber));
    absenceRecords.forEach((r) => addByWeekOrDate(r.isoYear, r.weekNumber || r.week, r.startDate));
    return Array.from(set).sort().reverse();
  }, [cachedCatalogs, overtimeRecords, attendanceRecords, annualOvertimeRecords, weeklyMatrixRecords, absenceRecords]);

  // Compute KPIs with deferred filters, thresholds & leader-department relational scope
  const kpis = useMemo(() => {
    return computeKPIs(overtimeRecords, attendanceRecords, deferredFilters, thresholds, baseTeCatalog.leaderToDepartments);
  }, [overtimeRecords, attendanceRecords, deferredFilters, thresholds, baseTeCatalog.leaderToDepartments]);

  // Número de filtros activos para badge en botón de móvil
  const activeFiltersCount = useMemo(() => {
    let count = 0;
    if (filters.leaders.length > 0 && !filters.leaders.includes('ALL')) count++;
    if (filters.departments.length > 0 && !filters.departments.includes('ALL')) count++;
    if (filters.weeks && filters.weeks.length > 0 && !filters.weeks.includes('ALL')) count++;
    else if (filters.isoWeek && filters.isoWeek !== 'ALL') count++;
    if (filters.months && filters.months.length > 0 && !filters.months.includes('ALL')) count++;
    else if (filters.month && filters.month !== 'ALL') count++;
    if (filters.startDate || filters.endDate || filters.specificDate) count++;
    if (filters.overtimeStatus && filters.overtimeStatus !== 'ALL') count++;
    if (filters.searchTerm && filters.searchTerm.trim()) count++;
    return count;
  }, [filters]);

  // Disparar evento de resize al colapsar/expandir filtros o barra lateral para evitar que las gráficas de Recharts se queden en blanco
  useEffect(() => {
    const t1 = setTimeout(() => {
      window.dispatchEvent(new Event('resize'));
    }, 50);
    const t2 = setTimeout(() => {
      window.dispatchEvent(new Event('resize'));
    }, 320);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [filtersCollapsed, sidebarCollapsed]);

  const handleFilterChange = (updated: Partial<GlobalFilterState>) => {
    startFilterTransition(() => {
      setFilters((prev) => ({ ...prev, ...updated }));
    });
  };

  const handleResetFilters = () => {
    startFilterTransition(() => {
      setFilters(DEFAULT_FILTERS);
    });
  };

  const handleResetSeedData = async () => {
    await reloadData();
  };

  const handleClearDatabase = async () => {
    await AppStorage.clearAllData();
    await reloadData();
    handleResetFilters();
  };

  const handleSaveLeader = async (updated: DepartmentLeader, originalDepartment?: string) => {
    if (originalDepartment && originalDepartment !== updated.department) {
      await AppStorage.updateDepartmentLeader(originalDepartment, updated);
    } else {
      await AppStorage.addDepartmentLeader(updated);
    }
    await reloadData();
  };

  const handleDeleteLeader = async (department: string) => {
    await AppStorage.deleteDepartmentLeader(department);
    await reloadData();
  };

  const handleCreateLeader = async (newLeader: DepartmentLeader) => {
    await AppStorage.addDepartmentLeader(newLeader);
    await reloadData();
  };

  const handleSaveReasons = async (reasons: ReasonCatalogItem[]) => {
    await AppStorage.saveReasonsCatalog(reasons);
    await reloadData();
  };

  const handleSaveThresholds = async (newThresholds: ThresholdConfig) => {
    await AppStorage.saveThresholds(newThresholds);
    await reloadData();
  };

  const handleClearIncidents = async () => {
    await AppStorage.saveAuditIncidents([]);
    await reloadData();
  };

  const handleDeleteBatch = async (batchId: string, fileName?: string) => {
    await AppStorage.deleteImportBatch(batchId, fileName);
    await reloadData();
  };

  const handleUpdateBatch = async (batchId: string, updated: Partial<import('./types').ImportHistoryItem>) => {
    await AppStorage.updateImportBatch(batchId, updated);
    await reloadData();
  };

  const handleClearDemoData = async () => {
    await AppStorage.clearDemoData();
    await reloadData();
  };

  // Rango de fechas efectivo para el Header:
  // Si el usuario filtra únicamente por Mes (sin semanas ni fechas custom), mostrar el rango exacto oficial del mes operativo
  const effectiveDateRange = useMemo(() => {
    const hasSpecificWeeks = filters.weeks && filters.weeks.length > 0 && !filters.weeks.includes('ALL');
    const hasIsoWeek = filters.isoWeek && filters.isoWeek !== 'ALL';
    const hasCustomDates = Boolean(filters.startDate || filters.endDate || filters.specificDate);

    if (!hasSpecificWeeks && !hasIsoWeek && !hasCustomDates) {
      const selectedMonths =
        filters.months && filters.months.length > 0
          ? filters.months
          : filters.month && filters.month !== 'ALL'
            ? [filters.month]
            : [];

      if (selectedMonths.length === 1 && !selectedMonths.includes('ALL')) {
        const selMonth = selectedMonths[0];
        const range = getOperationalMonthDateRange(selMonth);
        return {
          start: range.start,
          end: range.end,
          weekRangeLabel: `Semana ${range.startWeek} a Semana ${range.endWeek}`,
        };
      }
    }

    return kpis.dateRangeCovered;
  }, [filters.weeks, filters.isoWeek, filters.startDate, filters.endDate, filters.specificDate, filters.months, filters.month, kpis.dateRangeCovered]);

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-slate-100 text-slate-800 antialiased font-sans">
      {/* Top Application Header */}
      <Header
        currentSection={currentSection}
        onNavigate={setCurrentSection}
        dateRange={effectiveDateRange}
        filteredRecordsCount={{
          ot: kpis.filteredOvertime.length,
          att: kpis.filteredAttendance.length,
        }}
        totalRecordsCount={{
          ot: overtimeRecords.length,
          att: attendanceRecords.length,
        }}
        onResetSeedData={handleResetSeedData}
        onSyncCloud={handleSyncCloud}
        lastSyncTimestamp={lastSyncTimestamp}
        isSyncing={isSyncing}
        onOpenMobileMenu={() => setMobileMenuOpen(true)}
        onOpenMobileFilters={() => setMobileFiltersOpen(true)}
        activeFiltersCount={activeFiltersCount}
        showFiltersButton={currentSection !== 'import' && currentSection !== 'catalogs'}
      />

      {/* Main Container */}
      <div className="flex-1 flex min-w-0 min-h-0 overflow-hidden relative">
        {/* Desktop Navigation Sidebar (Fijo y Estático) */}
        <div className="hidden lg:flex shrink-0 h-full">
          <Sidebar
            currentSection={currentSection}
            onNavigate={setCurrentSection}
            collapsed={sidebarCollapsed}
            onToggleCollapse={() => setSidebarCollapsed(!sidebarCollapsed)}
            pendingOtCount={kpis.pendingOtRequests}
            auditIncidentsCount={auditIncidents.length}
          />
        </div>

        {/* Desktop Global Filter Bar (Fijo y Estático en vistas analíticas) */}
        {currentSection !== 'import' && currentSection !== 'catalogs' && (
          <div className="hidden lg:flex shrink-0 h-full">
            <GlobalFilters
              filters={filters}
              onChangeFilters={handleFilterChange}
              onResetFilters={handleResetFilters}
              availableCompanies={availableCompanies}
              availableDepartments={availableDepartments}
              availableLeaders={availableLeaders}
              availableWeeks={availableWeeks}
              availableMonths={availableMonths}
              filteredCounts={{
                ot: kpis.filteredOvertime.length,
                att: kpis.filteredAttendance.length,
              }}
              totalRecordsCount={{
                ot: overtimeRecords.length,
                att: attendanceRecords.length,
              }}
              isCollapsed={filtersCollapsed}
              onToggleCollapse={() => setFiltersCollapsed(!filtersCollapsed)}
              onToggleCollapsed={() => setFiltersCollapsed(!filtersCollapsed)}
              leaderToDeptMap={baseTeCatalog.leaderToDepartments}
            />
          </div>
        )}

        {/* Content Area (Scroll independiente únicamente en tablas y gráficas) */}
        <main className="flex-1 min-w-0 overflow-y-auto p-3 sm:p-4 md:p-6 lg:p-8 space-y-6">
          <ViewErrorBoundary>
            <Suspense fallback={<ViewSkeleton />}>
              {currentSection === 'executive' && (
                <ExecutiveSummaryView
                  kpis={kpis}
                  thresholds={thresholds}
                  onNavigate={setCurrentSection}
                  annualOvertime={annualOvertimeRecords}
                  matrixRecords={weeklyMatrixRecords}
                  absenceRecords={absenceRecords}
                  allOvertime={overtimeRecords}
                  allAttendance={attendanceRecords}
                  filters={filters}
                  leaderToDeptMap={baseTeCatalog.leaderToDepartments}
                />
              )}

              {currentSection === 'overtime' && (
                <OvertimeAnalysisView
                  kpis={kpis}
                  allOvertime={overtimeRecords}
                  allAttendance={attendanceRecords}
                  annualOvertime={annualOvertimeRecords}
                  matrixRecords={weeklyMatrixRecords}
                  filters={filters}
                  isSyncing={isSyncing}
                  onSyncCloud={handleSyncCloud}
                  leaderToDeptMap={baseTeCatalog.leaderToDepartments}
                />
              )}

              {currentSection === 'attendance' && (
                <AttendanceAnalysisView
                  kpis={kpis}
                  allAttendance={attendanceRecords}
                  allOvertime={overtimeRecords}
                  absenceRecords={absenceRecords}
                  filters={filters}
                  isSyncing={isSyncing}
                  onSyncCloud={handleSyncCloud}
                  leaderToDeptMap={baseTeCatalog.leaderToDepartments}
                />
              )}

              {currentSection === 'departments' && (
                <DepartmentsLeadersView
                  kpis={kpis}
                  leadersCatalog={departmentLeaders}
                  onSaveLeader={handleSaveLeader}
                  onDeleteLeader={handleDeleteLeader}
                  onCreateLeader={handleCreateLeader}
                  thresholds={thresholds}
                />
              )}

              {currentSection === 'import' && (
                <FileImportView
                  reasonsCatalog={reasonsCatalog}
                  importHistory={importHistory}
                  onImportCompleted={() => {
                    reloadData();
                    setCurrentSection('executive');
                  }}
                  onClearDatabase={handleClearDatabase}
                  onDeleteBatch={handleDeleteBatch}
                  onUpdateBatch={handleUpdateBatch}
                  onClearDemoData={handleClearDemoData}
                  onRefreshData={reloadData}
                  onSyncCloud={handleSyncCloud}
                  isSyncing={isSyncing}
                  lastSyncTimestamp={lastSyncTimestamp}
                  weeklyMatrixRecords={weeklyMatrixRecords}
                  annualOvertimeRecords={annualOvertimeRecords}
                  absenceRecords={absenceRecords}
                  totalRecords={{
                    ot: overtimeRecords.length,
                    att: attendanceRecords.length,
                  }}
                />
              )}

              {currentSection === 'catalogs' && (
                <CatalogsConfigView
                  reasonsCatalog={reasonsCatalog}
                  onSaveReasons={handleSaveReasons}
                  leadersCatalog={departmentLeaders}
                  onSaveLeaders={setDepartmentLeaders}
                  onSaveLeader={handleSaveLeader}
                  onDeleteLeader={handleDeleteLeader}
                  onCreateLeader={handleCreateLeader}
                  thresholds={thresholds}
                  onSaveThresholds={handleSaveThresholds}
                  onRefreshData={reloadData}
                />
              )}
            </Suspense>
          </ViewErrorBoundary>
        </main>
      </div>

      {/* Drawer Móvil: Menú Lateral (☰) */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/70 backdrop-blur-xs transition-opacity animate-in fade-in duration-200"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <div className="relative w-[88vw] max-w-[340px] h-full bg-slate-900 z-10 shadow-2xl flex flex-col animate-in slide-in-from-left duration-250">
            <div className="p-3.5 border-b border-slate-800 flex items-center justify-between text-white">
              <div className="flex items-center gap-2">
                <i className="bi bi-grid-fill text-blue-400"></i>
                <span className="font-bold text-sm">Módulos del Sistema</span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                aria-label="Cerrar menú móvil"
              >
                <i className="bi bi-x-lg text-base"></i>
              </button>
            </div>
            <div className="flex-1 overflow-y-auto">
              <Sidebar
                currentSection={currentSection}
                onNavigate={(sec) => {
                  setCurrentSection(sec);
                  setMobileMenuOpen(false);
                }}
                collapsed={false}
                onToggleCollapse={() => { }}
                pendingOtCount={kpis.pendingOtRequests}
                auditIncidentsCount={auditIncidents.length}
                isMobileDrawer={true}
              />
            </div>
          </div>
        </div>
      )}

      {/* Drawer Móvil: Filtros Globales (🌪️) con botón "Aplicar / Cerrar" */}
      {mobileFiltersOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex justify-end">
          <div
            className="fixed inset-0 bg-slate-950/70 backdrop-blur-xs transition-opacity animate-in fade-in duration-200"
            onClick={() => setMobileFiltersOpen(false)}
            aria-hidden="true"
          />
          <div className="relative w-[88vw] max-w-[340px] h-full bg-slate-900 z-10 shadow-2xl flex flex-col animate-in slide-in-from-right duration-250">
            <div className="p-3.5 border-b border-slate-800 flex items-center justify-between text-white">
              <div className="flex items-center gap-2">
                <span className="text-sm" aria-hidden="true">🌪️</span>
                <span className="font-bold text-sm">Filtros Globales</span>
                {activeFiltersCount > 0 && (
                  <span className="bg-blue-600 text-white text-[10px] font-bold px-2 py-0.5 rounded-full shadow-xs">
                    {activeFiltersCount} activo{activeFiltersCount > 1 ? 's' : ''}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setMobileFiltersOpen(false)}
                className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                aria-label="Cerrar filtros"
              >
                <i className="bi bi-x-lg text-base"></i>
              </button>
            </div>

            <div className="flex-1 overflow-y-auto">
              <GlobalFilters
                filters={filters}
                onChangeFilters={handleFilterChange}
                onResetFilters={handleResetFilters}
                availableCompanies={availableCompanies}
                availableDepartments={availableDepartments}
                availableLeaders={availableLeaders}
                availableWeeks={availableWeeks}
                availableMonths={availableMonths}
                filteredCounts={{
                  ot: kpis.filteredOvertime.length,
                  att: kpis.filteredAttendance.length,
                }}
                totalRecordsCount={{
                  ot: overtimeRecords.length,
                  att: attendanceRecords.length,
                }}
                isCollapsed={false}
                onToggleCollapsed={() => { }}
                hideCollapseButton={true}
                leaderToDeptMap={baseTeCatalog.leaderToDepartments}
              />
            </div>

            {/* Botón Aplicar / Cerrar en la parte inferior */}
            <div className="p-3.5 bg-slate-900 border-t border-slate-800 shadow-lg">
              <button
                type="button"
                onClick={() => setMobileFiltersOpen(false)}
                className="w-full min-h-[42px] py-2.5 px-4 bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold rounded-lg shadow-md flex items-center justify-center gap-2 transition-all cursor-pointer active:scale-98"
              >
                <i className="bi bi-check2 text-base"></i>
                <span>Aplicar / Cerrar Filtros</span>
                {activeFiltersCount > 0 && (
                  <span className="bg-blue-800 text-blue-100 text-[10px] font-mono px-2 py-0.5 rounded-full">
                    {activeFiltersCount}
                  </span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
