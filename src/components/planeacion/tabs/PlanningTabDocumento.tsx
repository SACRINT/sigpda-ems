'use client';

import React, { useState } from 'react';
import toast from 'react-hot-toast';
import type { GeneratedPlanningContent, Planning, PlanningExtra, SecuenciaBloque, SecuenciaSesion } from '@/types/planning';
import type { ActiveWorkTextbook, GenerationProgressState } from '@/types/work-textbook';
import { useEditorialBook } from '@/hooks/useEditorialBook';
import EditorialSubscriptionModal from '@/components/ui/EditorialSubscriptionModal';
import { resolveCurricularBlocks } from '@/lib/curricular-blocks';
import { partitionBlockSessionsByActivities } from '@/lib/planning-session-partitioner';
import { useBlockMaterialReviews } from '@/hooks/useBlockMaterialReviews';
import PlanningDownloadsHub from '@/components/planeacion/PlanningDownloadsHub';
import QuickEditPlanningModal from '@/components/planeacion/QuickEditPlanningModal';
import DUAAdjustmentsCard from '@/components/planeacion/DUAAdjustmentsCard';
import WorkbookPreviewModal, {
  countSessionsWithAplicacionResuelta,
  isWorkbookContractV3,
} from '@/components/planeacion/WorkbookPreviewModal';
import { evaluateDBEPA } from '@/lib/planning/dbepa-quality-gate';
import {
  FileText, Zap, BookOpen, Download, RefreshCw, AlertTriangle,
  CheckCircle, ChevronDown, ChevronUp, Library, Edit3, Lock, Eye, Sparkles
} from 'lucide-react';

export interface BlockWorkbookItem {
  loaded: boolean;
  generating: boolean;
  workbook: ActiveWorkTextbook | null;
  version?: number;
  progress: GenerationProgressState | null;
  error: string | null;
}

export interface PlanningTabDocumentoProps {
  planning: Planning;
  sequenceData?: Record<number, SecuenciaBloque>;
  extras?: PlanningExtra[];
  totalSessions?: number;
  onOpenA4Modal?: () => void;
  onNavigateToLessonPlans?: () => void;
  onNavigateToSolucionario?: () => void;
  onNavigateToInstrumentos?: () => void;
  onNavigateToGuiasPractica?: () => void;
  downloadingPdf?: boolean;
  handleDownloadPdf?: () => Promise<void> | void;
  handleDownloadSecuenciaPdf?: () => Promise<void> | void;
  downloadingSeqPdf?: boolean;
  isEditorialGenerating?: boolean;
  handleExportEditorial?: () => Promise<void> | void;
  editorialEngineEnabled?: boolean;
  showGenerationTelemetry?: boolean;
  accumulatedWorkbookWords?: number;
  macroTargetWords?: number;
  generatedWorkbookCount?: number;
  totalWorkbookBlocks?: number;
  blockWordCountDetails?: string[];
  semestralThresholdMet?: boolean;
  semestralReady?: boolean;
  generatingSeqBlock?: number | null;
  editingSeqBlock?: number | null;
  expandedSeqBlock?: number | null;
  blockWorkbooks?: Record<number, BlockWorkbookItem>;
  editedSessions?: Record<number, SecuenciaSesion[]>;
  handleGenerateSecuencia?: (blockIdx: number) => Promise<void>;
  setExpandedSeqBlock?: React.Dispatch<React.SetStateAction<number | null>>;
  handleSyncSuite?: (blockIdx: number) => Promise<void>;
  syncingSuite?: number | null;
  handleGenerateWorkbook?: (blockIdx: number) => Promise<void>;
  seqMessage?: { block: number; text: string; type: 'success' | 'error' } | null;
  handleSaveSecuencia?: (blockIdx: number) => Promise<void>;
  setEditingSeqBlock?: React.Dispatch<React.SetStateAction<number | null>>;
  handleStartEdit?: (blockIdx: number) => void;
  handleUpdateEditedSession?: (blockIndex: number, sessionIdx: number, field: keyof SecuenciaSesion, val: unknown) => void;
  canEditDocument?: boolean;
  onPlanningUpdated?: (updatedContent: GeneratedPlanningContent) => void;
}

function formatDurationMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0
    ? `${minutes}m ${seconds.toString().padStart(2, '0')}s`
    : `${seconds}s`;
}

function ElapsedTimer({
  startedAt,
  completedAt,
  durationMs,
}: {
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
}) {
  const [now, setNow] = React.useState<number | null>(null);

  React.useEffect(() => {
    if (!startedAt || completedAt || durationMs !== undefined) return;
    const kickoff = window.setTimeout(() => setNow(Date.now()), 0);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearTimeout(kickoff);
      window.clearInterval(timer);
    };
  }, [startedAt, completedAt, durationMs]);

  if (durationMs === undefined && !startedAt) return null;
  if (!completedAt && durationMs === undefined && now === null) return null;

  const startMs = startedAt ? Date.parse(startedAt) : NaN;
  const endMs = completedAt ? Date.parse(completedAt) : now ?? startMs;
  const elapsed =
    durationMs ?? (Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : 0);

  return (
    <span
      title={completedAt ? 'Duración total de la generación' : 'Tiempo transcurrido de generación'}
      style={{ fontVariantNumeric: 'tabular-nums' }}
    >
      ⏱ {formatDurationMs(elapsed)}
    </span>
  );
}

function RetryCountdown({ nextRetryAt }: { nextRetryAt: string }) {
  const [now, setNow] = React.useState<number | null>(null);

  React.useEffect(() => {
    const kickoff = window.setTimeout(() => setNow(Date.now()), 0);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearTimeout(kickoff);
      window.clearInterval(timer);
    };
  }, []);

  const target = Date.parse(nextRetryAt);
  const remaining = Number.isFinite(target) && now !== null
    ? Math.max(0, Math.ceil((target - now) / 1000))
    : null;

  return (
    <span style={{ color: '#fbbf24', fontWeight: 700 }}>
      {remaining !== null && remaining > 0
        ? `Reanudando en ${remaining}s...`
        : 'Reanudando...'}
    </span>
  );
}

export default function PlanningTabDocumento({
  planning,
  sequenceData = {},
  extras = [],
  totalSessions,
  onOpenA4Modal,
  onNavigateToLessonPlans,
  onNavigateToSolucionario,
  onNavigateToInstrumentos,
  onNavigateToGuiasPractica,
  downloadingPdf = false,
  handleDownloadPdf,
  handleDownloadSecuenciaPdf = async () => {},
  downloadingSeqPdf = false,
  accumulatedWorkbookWords = 0,
  macroTargetWords = 0,
  generatedWorkbookCount = 0,
  totalWorkbookBlocks = 0,
  blockWordCountDetails = [],
  semestralThresholdMet = false,
  semestralReady = false,
  generatingSeqBlock = null,
  editingSeqBlock = null,
  expandedSeqBlock = null,
  blockWorkbooks = {},
  editedSessions = {},
  handleGenerateSecuencia = async () => {},
  setExpandedSeqBlock = () => {},
  handleSyncSuite = async () => {},
  syncingSuite = null,
  handleGenerateWorkbook = async () => {},
  seqMessage = null,
  handleSaveSecuencia = async () => {},
  setEditingSeqBlock = () => {},
  handleStartEdit = () => {},
  handleUpdateEditedSession = () => {},
  isEditorialGenerating = false,
  handleExportEditorial,
  editorialEngineEnabled = false,
  showGenerationTelemetry = false,
  canEditDocument = false,
  onPlanningUpdated,
}: PlanningTabDocumentoProps) {
  const [localContent, setLocalContent] = useState<GeneratedPlanningContent | null>(
    (planning?.contentJson as GeneratedPlanningContent) || null
  );

  React.useEffect(() => {
    if (planning?.contentJson) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLocalContent(planning.contentJson as GeneratedPlanningContent);
    }
  }, [planning?.contentJson]);

  const content = localContent || (planning?.contentJson as GeneratedPlanningContent | null);
  const handleDUAGenerated = (ajustesDUA: GeneratedPlanningContent['ajustesDUA']) => {
    if (!ajustesDUA) return;
    const nextContent = content ? { ...content, ajustesDUA } : content;
    if (nextContent) {
      setLocalContent(nextContent);
      onPlanningUpdated?.(nextContent);
    }
  };
  const curricularBlocks = resolveCurricularBlocks(content, planning);
  const dbepaAudit = evaluateDBEPA(content, {
    uacName: planning.uacName,
    semester: planning.semester,
  });
  const dbepaEmoji = dbepaAudit.semaforo === 'verde' ? '🟢' : dbepaAudit.semaforo === 'amarillo' ? '🟡' : '🔴';
  const s1 = content?.sectionI;
  const isLaboral = s1?.component?.toLowerCase().includes('laboral') || false;
  const activityLabel = isLaboral ? 'Actividades Clave' : 'Propósitos y Contenidos formativos';
  const allBlocksGenerated = (generatedWorkbookCount === totalWorkbookBlocks && totalWorkbookBlocks > 0);
  const isEditorialEngineEnabled = Boolean(editorialEngineEnabled);
  const hasPlanningId = Boolean(planning?.id);

  const blockMaterialReviews = useBlockMaterialReviews(planning, blockWorkbooks, sequenceData, extras);

  const [showSubscriptionModal, setShowSubscriptionModal] = useState(false);
  const [showQuickEditModal, setShowQuickEditModal] = useState(false);
  const [confirmSeqRegen, setConfirmSeqRegen] = useState<number | null>(null);
  const [confirmWbRegen, setConfirmWbRegen] = useState<number | null>(null);
  const [previewWorkbookBlock, setPreviewWorkbookBlock] = useState<number | null>(null);
  const [collapsedSectionI, setCollapsedSectionI] = useState(false);
  const [collapsedSectionII, setCollapsedSectionII] = useState(false);
  const [collapsedDosificacion, setCollapsedDosificacion] = useState(false);

  const fallbackSessionCount = React.useMemo(() => {
    return curricularBlocks.reduce((acc, b) => {
      const seqSessions = sequenceData[b.blockIndex]?.sessions?.length;
      return acc + (seqSessions ?? b.hours);
    }, 0);
  }, [curricularBlocks, sequenceData]);
  const effectiveTotalSessions = totalSessions ?? fallbackSessionCount;
  const editorialBook = useEditorialBook({
    planningId: planning?.id,
    onPremiumRequired: () => {
      toast.dismiss('editorial-toast');
      setShowSubscriptionModal(true);
    },
    onCompleted: () => {
      toast.dismiss('editorial-toast');
      toast.success('¡Libro editorial generado con éxito!');
    },
    onError: (msg) => {
      toast.dismiss('editorial-toast');
      toast.error(msg);
    },
  });

  const isGenerating = isEditorialGenerating || editorialBook.status === 'generating';

  const onExportClick = async () => {
    if (handleExportEditorial) {
      await handleExportEditorial();
      return;
    }
    toast.loading('Generando libro editorial de alta gama…', { id: 'editorial-toast' });
    try {
      const ok = await editorialBook.generateBook();
      if (!ok) {
        toast.dismiss('editorial-toast');
        if (editorialBook.isPremiumRequired) {
          setShowSubscriptionModal(true);
        }
      }
    } catch {
      toast.dismiss('editorial-toast');
    }
  };

  return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {content && (
            <div
              data-testid="dbepa-summary"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
                padding: '10px 16px',
                borderRadius: '10px',
                border: '1px solid var(--c-border)',
                background: 'var(--c-bg-elevated)',
              }}
            >
              <span style={{ fontSize: '22px' }} aria-label={`Semáforo DBEPA ${dbepaAudit.semaforo}`}>
                {dbepaEmoji}
              </span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1px' }}>
                <strong style={{ fontSize: '13px', color: 'var(--c-text)' }}>
                  Quality Gate DBEPA: {dbepaAudit.score}/100
                </strong>
                <span style={{ fontSize: '12px', color: 'var(--c-text-muted)' }}>
                  {dbepaAudit.passed}/{dbepaAudit.total} criterios cumplidos · Consulta el desglose en Calidad → Quality Gate DBEPA
                </span>
              </div>
            </div>
          )}
          {/* ── BARRA DE ACCIONES EDITORIAL (FASE 3 — TAREA 1 & 2) ── */}
          {isEditorialEngineEnabled && (
            <div
              data-testid="editorial-action-bar"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '12px',
                padding: '12px 18px',
                background: 'var(--c-bg-elevated)',
                border: '1px solid var(--c-border)',
                borderRadius: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Library size={18} style={{ color: 'var(--c-accent-bright)' }} />
                <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--c-text)' }}>
                  Motor Editorial de Alta Gama
                </span>
                <span
                  style={{
                    fontSize: '11px',
                    padding: '2px 8px',
                    borderRadius: '10px',
                    background: 'rgba(99, 102, 241, 0.15)',
                    color: 'var(--c-accent-bright)',
                    fontWeight: 700,
                  }}
                >
                  MCCEMS · Typst 0.15
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                {editorialBook.status === 'completed' && editorialBook.downloadUrl && (
                  <a
                    href={`/api/pdf/libro-editorial/${planning?.id}/download`}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="btn-descargar-editorial"
                    className="btn"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '8px 16px',
                      fontSize: '13px',
                      fontWeight: 600,
                      borderRadius: '8px',
                      background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                      color: '#ffffff',
                      textDecoration: 'none',
                      boxShadow: '0 4px 12px rgba(16, 185, 129, 0.25)',
                    }}
                  >
                    <Download size={15} /> Descargar PDF
                  </a>
                )}
                <button
                  type="button"
                  data-testid="btn-exportar-editorial"
                  id="btn-exportar-editorial"
                  onClick={onExportClick}
                  disabled={!hasPlanningId || isGenerating}
                  className="btn"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '8px 16px',
                    fontSize: '13px',
                    fontWeight: 600,
                    borderRadius: '8px',
                    background: (!hasPlanningId || isGenerating)
                      ? 'var(--c-bg-muted)'
                      : 'linear-gradient(135deg, #7c3aed 0%, #4f46e5 100%)',
                    color: '#ffffff',
                    border: '1px solid rgba(167, 139, 250, 0.4)',
                    cursor: (!hasPlanningId || isGenerating) ? 'not-allowed' : 'pointer',
                    opacity: (!hasPlanningId || isGenerating) ? 0.6 : 1,
                    transition: 'all 0.15s ease',
                    boxShadow: (!hasPlanningId || isGenerating) ? 'none' : '0 4px 12px rgba(124, 58, 237, 0.25)',
                  }}
                  title="Exportar Libro Editorial de Alta Gama (Imprenta)"
                >
                  {isGenerating ? (
                    <RefreshCw size={15} className="animate-spin" />
                  ) : (
                    <BookOpen size={15} />
                  )}
                  <span>{isGenerating ? 'Generando Libro…' : 'Exportar Libro Editorial'}</span>
                </button>
              </div>
            </div>
          )}
          {isEditorialEngineEnabled && showSubscriptionModal && (
            <EditorialSubscriptionModal
              isOpen={showSubscriptionModal}
              onClose={() => setShowSubscriptionModal(false)}
            />
          )}

          {/* ── CENTRO DE DESCARGAS Y ENTREGABLES (Fase 2 Rediseño) ── */}
          <PlanningDownloadsHub
            planning={planning}
            sequenceData={sequenceData}
            extras={extras}
            totalSessions={effectiveTotalSessions}
            generatedWorkbookCount={generatedWorkbookCount}
            totalWorkbookBlocks={totalWorkbookBlocks}
            semestralReady={semestralReady}
            blockReviews={blockMaterialReviews}
            downloadingPdf={downloadingPdf}
            downloadingSeqPdf={downloadingSeqPdf}
            onDownloadPdf={handleDownloadPdf}
            onDownloadSecuenciaPdf={handleDownloadSecuenciaPdf}
            onOpenA4Modal={onOpenA4Modal}
            onNavigateToLessonPlans={onNavigateToLessonPlans}
            onNavigateToSolucionario={onNavigateToSolucionario}
            onNavigateToInstrumentos={onNavigateToInstrumentos}
            onNavigateToGuiasPractica={onNavigateToGuiasPractica}
          />

          {/* Section I */}
          <div className="section-card">
            <div className="section-card-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => setCollapsedSectionI((prev) => !prev)}
                  style={{
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid var(--c-border)',
                    borderRadius: '6px',
                    color: 'var(--c-text-2)',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '26px',
                    height: '26px',
                    padding: 0,
                  }}
                  aria-expanded={!collapsedSectionI}
                  aria-controls="section-body-I"
                  title={collapsedSectionI ? 'Desplegar sección' : 'Plegar sección'}
                >
                  {collapsedSectionI ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
                </button>
                <span className="section-card-title">I. Datos Generales y Administrativos</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {canEditDocument ? (
                  <button
                    type="button"
                    onClick={() => setShowQuickEditModal(true)}
                    className="btn btn-secondary btn-sm"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontSize: '12px',
                      padding: '4px 10px',
                      border: '1px solid rgba(59, 130, 246, 0.4)',
                      background: 'rgba(59, 130, 246, 0.1)',
                      color: '#60a5fa',
                      borderRadius: '6px',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                    title="Modifica grupos, docente, plantel o propósitos antes de descargar"
                  >
                    <Edit3 size={13} /> Editar Datos (Premium)
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowSubscriptionModal(true)}
                    className="btn btn-secondary btn-sm"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontSize: '12px',
                      padding: '4px 10px',
                      border: '1px solid rgba(234, 179, 8, 0.4)',
                      background: 'rgba(234, 179, 8, 0.1)',
                      color: '#facc15',
                      borderRadius: '6px',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                    title="Exclusivo para cuentas Premium o Administrador"
                  >
                    <Lock size={13} /> Editar Datos <span style={{ fontSize: '9px', background: '#eab308', color: '#000', padding: '1px 4px', borderRadius: '3px', fontWeight: 800 }}>PRO</span>
                  </button>
                )}
              </div>
            </div>
            {!collapsedSectionI && (
              <div id="section-body-I" role="region" aria-label="Datos Generales y Administrativos" className="section-card-body">
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
                  <div><strong>Docente:</strong> {s1?.teacherName}</div>
                  <div><strong>UAC/Ubicación:</strong> {s1?.uacName}</div>
                  <div><strong>Semestre:</strong> {s1?.semester}° Semestre</div>
                  <div><strong>Grupos:</strong> {s1?.groups}</div>
                  <div><strong>Carga horaria:</strong> {s1?.totalHours} hrs.</div>
                  <div><strong>Subsistema:</strong> {s1?.subsystem}</div>
                </div>
              </div>
            )}
          </div>

          {content && (
            <QuickEditPlanningModal
              isOpen={showQuickEditModal}
              onClose={() => setShowQuickEditModal(false)}
              planningId={planning.id}
              content={content}
              onSaveSuccess={(updated) => {
                setLocalContent(updated);
                if (onPlanningUpdated) {
                  onPlanningUpdated(updated);
                }
              }}
            />
          )}

          {/* Section II */}
          <div className="section-card">
            <div
              className="section-card-header"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => setCollapsedSectionII((prev) => !prev)}
                  style={{
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid var(--c-border)',
                    borderRadius: '6px',
                    color: 'var(--c-text-2)',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '26px',
                    height: '26px',
                    padding: 0,
                  }}
                  aria-expanded={!collapsedSectionII}
                  aria-controls="section-body-II"
                  title={collapsedSectionII ? 'Desplegar sección' : 'Plegar sección'}
                >
                  {collapsedSectionII ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
                </button>
                <span className="section-card-title">II. Propósito Formativo (Intencionalidad Curricular)</span>
              </div>
            </div>
            {!collapsedSectionII && (
              <div id="section-body-II" role="region" aria-label="Propósito Formativo" className="section-card-body">
                <p style={{ marginBottom: '16px', lineHeight: 1.6 }}>{content?.sectionII?.purpose}</p>
                
                <p style={{ fontWeight: 600, marginBottom: '6px' }}>Resultados de Aprendizaje:</p>
                <ul style={{ listStyleType: 'disc', paddingLeft: '20px', marginBottom: '16px' }}>
                  {content?.sectionII?.learningOutcomes?.map((out, idx) => (
                    <li key={idx} style={{ marginBottom: '4px', fontSize: '14px' }}>{out}</li>
                  ))}
                </ul>

                <p><strong>Vinculación PAEC:</strong></p>
                <p style={{ color: 'var(--c-text-2)', fontStyle: 'italic', fontSize: '14px' }}>
                  {content?.sectionII?.paecConnection}
                </p>
              </div>
            )}
          </div>

          <DUAAdjustmentsCard
            planningId={planning.id}
            ajustesDUA={content?.ajustesDUA}
            canEdit={canEditDocument}
            onGenerated={handleDUAGenerated}
          />

          {/* Activities Dosificación Table */}
          {content?.sectionII?.activities && (
            <div className="section-card">
              <div
                className="section-card-header"
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <button
                    type="button"
                    onClick={() => setCollapsedDosificacion((prev) => !prev)}
                    style={{
                      background: 'rgba(255, 255, 255, 0.05)',
                      border: '1px solid var(--c-border)',
                      borderRadius: '6px',
                      color: 'var(--c-text-2)',
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: '26px',
                      height: '26px',
                      padding: 0,
                    }}
                    aria-expanded={!collapsedDosificacion}
                    aria-controls="section-body-dosificacion"
                    title={collapsedDosificacion ? 'Desplegar tabla' : 'Plegar tabla'}
                  >
                    {collapsedDosificacion ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
                  </button>
                  <span className="section-card-title">Dosificación de Actividades Clave y Tiempos</span>
                </div>
              </div>
              {!collapsedDosificacion && (
                <div id="section-body-dosificacion" role="region" aria-label="Dosificación de Actividades Clave" className="section-card-body" style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                    <thead>
                      <tr style={{ background: 'var(--c-bg-elevated)', color: 'var(--c-text)', borderBottom: '1px solid var(--c-border)' }}>
                        <th style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 700 }}>{activityLabel}</th>
                        <th style={{ padding: '10px 14px', textAlign: 'center', fontWeight: 700 }}>Corte de Evaluación</th>
                        <th style={{ padding: '10px 14px', textAlign: 'center', fontWeight: 700 }}>Horas</th>
                      </tr>
                    </thead>
                    <tbody>
                      {content.sectionII.activities.map((a, i) => (
                        <tr
                          key={i}
                          style={{
                            background: i % 2 === 0 ? 'var(--c-bg-surface)' : 'var(--c-bg-elevated)',
                            borderBottom: '1px solid var(--c-border)',
                          }}
                        >
                          <td style={{ padding: '10px 14px', fontWeight: 500, color: 'var(--c-text)' }}>{a.name}</td>
                          <td style={{ padding: '10px 14px', textAlign: 'center' }}>
                            <span style={{
                              display: 'inline-block',
                              padding: '3px 12px',
                              borderRadius: '12px',
                              fontWeight: 700,
                              fontSize: '12px',
                              background: 'rgba(99, 102, 241, 0.15)',
                              color: 'var(--c-accent-bright)',
                              border: '1px solid var(--c-accent-border)',
                            }}>
                              {a.corte || 'Corte ' + (i + 1)}
                            </span>
                          </td>
                          <td style={{ padding: '10px 14px', textAlign: 'center', fontWeight: 600, color: 'var(--c-text)' }}>{a.hours} hrs.</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Section IV: Secuencia Didáctica Completa por Momentos Pedagógicos (Opción A) */}
          <div className="section-card">
            <div className="section-card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
              <div>
                <span className="section-card-title">IV. Diseño de Secuencia Didáctica (Momentos Pedagógicos)</span>
                <p style={{ margin: '4px 0 0', fontSize: '13px', color: 'var(--c-text-muted)' }}>
                  Eslabón Didáctico Micro: Sesiones de 50 min distribuidas en Apertura, Desarrollo y Cierre.
                </p>
              </div>
            </div>

            <div className="section-card-body" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              {/* ── BANNER MAESTRO SEMESTRAL (FASE 4: COMPILADOR SIN TOKENS IA) ── */}
              <div
                id="libros-bloque"
                style={{
                  borderRadius: '12px',
                  padding: '18px 22px',
                  background: allBlocksGenerated
                    ? 'linear-gradient(135deg, rgba(30, 27, 75, 0.95) 0%, rgba(49, 46, 129, 0.95) 50%, rgba(30, 58, 138, 0.95) 100%)'
                    : 'linear-gradient(135deg, rgba(15, 23, 42, 0.85) 0%, rgba(30, 41, 59, 0.75) 100%)',
                  border: allBlocksGenerated
                    ? '1.5px solid rgba(167, 139, 250, 0.5)'
                    : '1px solid rgba(59, 130, 246, 0.25)',
                  boxShadow: allBlocksGenerated
                    ? '0 10px 30px -5px rgba(124, 58, 237, 0.35), 0 0 15px rgba(139, 92, 246, 0.2)'
                    : '0 4px 12px rgba(0, 0, 0, 0.2)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '16px',
                }}
              >
                <div style={{ flex: 1, minWidth: '300px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' }}>
                    <span
                      style={{
                        background: allBlocksGenerated
                          ? 'linear-gradient(135deg, #7c3aed 0%, #6366f1 100%)'
                          : 'rgba(148, 163, 184, 0.15)',
                        color: allBlocksGenerated ? '#ffffff' : '#cbd5e1',
                        fontSize: '11.5px',
                        fontWeight: 800,
                        padding: '3px 10px',
                        borderRadius: '20px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        border: allBlocksGenerated
                          ? '1px solid rgba(196, 181, 253, 0.4)'
                          : '1px solid rgba(148, 163, 184, 0.25)',
                      }}
                    >
                      <Library size={13} /> Compendio Semestral Maestro
                    </span>

                    <span
                      style={{
                        fontSize: '11.5px',
                        fontWeight: 700,
                        padding: '3px 10px',
                        borderRadius: '20px',
                        background: allBlocksGenerated ? 'rgba(16, 185, 129, 0.2)' : 'rgba(245, 158, 11, 0.18)',
                        color: allBlocksGenerated ? '#34d399' : '#fcd34d',
                        border: allBlocksGenerated ? '1px solid rgba(16, 185, 129, 0.4)' : '1px solid rgba(245, 158, 11, 0.35)',
                      }}
                    >
                      {allBlocksGenerated ? `✓ ${generatedWorkbookCount} de ${totalWorkbookBlocks} Bloques Listos` : `${generatedWorkbookCount} de ${totalWorkbookBlocks} Bloques Listos`}
                    </span>

                    <span
                      style={{
                        fontSize: '11px',
                        background: 'rgba(255, 255, 255, 0.08)',
                        color: '#94a3b8',
                        padding: '3px 8px',
                        borderRadius: '6px',
                      }}
                    >
                      ⚡ 0 Tokens IA (Ensamblado Instantáneo)
                    </span>

                    {(() => {
                      const qualityValues = Object.values(blockWorkbooks)
                        .map((item) => item?.workbook?.qualityScore)
                        .filter((s): s is number => typeof s === 'number');
                      const avgQuality = qualityValues.length > 0
                        ? Math.round(qualityValues.reduce((a, b) => a + b, 0) / qualityValues.length)
                        : null;

                      const alignmentValues = Object.values(blockWorkbooks)
                        .map((item) => item?.workbook?.planningAlignment?.score)
                        .filter((s): s is number => typeof s === 'number');
                      const avgAlignment = alignmentValues.length > 0
                        ? Math.round(alignmentValues.reduce((a, b) => a + b, 0) / alignmentValues.length)
                        : null;

                      const generatedWorkbooksList = Object.values(blockWorkbooks)
                        .map((item) => item?.workbook)
                        .filter((wb): wb is ActiveWorkTextbook => Boolean(wb));
                      const v3BlocksCount = generatedWorkbooksList.filter((wb) => isWorkbookContractV3(wb)).length;
                      const v2BlocksCount = generatedWorkbooksList.length - v3BlocksCount;

                      return (
                        <>
                          {generatedWorkbooksList.length > 0 && (
                            <span
                              data-testid="semestral-contract-badge"
                              style={{
                                fontSize: '11.5px',
                                fontWeight: 700,
                                padding: '3px 10px',
                                borderRadius: '20px',
                                background: v2BlocksCount === 0 ? 'rgba(16, 185, 129, 0.2)' : 'rgba(245, 158, 11, 0.18)',
                                color: v2BlocksCount === 0 ? '#34d399' : '#fcd34d',
                                border: `1px solid ${v2BlocksCount === 0 ? 'rgba(16, 185, 129, 0.4)' : 'rgba(245, 158, 11, 0.35)'}`,
                              }}
                              title={
                                v2BlocksCount === 0
                                  ? 'Todos los bloques generados cumplen Calidad Editorial v3 con Caso Aplicado Resuelto.'
                                  : `${v2BlocksCount} de ${generatedWorkbooksList.length} bloque(s) siguen en versión v2. Actualiza los bloques para exportar en Calidad Editorial v3.`
                              }
                            >
                              {v2BlocksCount === 0
                                ? '✓ Calidad Editorial v3'
                                : `Versión v2 · ${v2BlocksCount} bloque${v2BlocksCount === 1 ? '' : 's'} por actualizar a v3`}
                            </span>
                          )}
                          {avgQuality !== null && (
                            <span
                              style={{
                                fontSize: '11.5px',
                                fontWeight: 700,
                                padding: '3px 10px',
                                borderRadius: '20px',
                                background: avgQuality >= 80 ? 'rgba(16, 185, 129, 0.2)' : 'rgba(245, 158, 11, 0.18)',
                                color: avgQuality >= 80 ? '#34d399' : '#fcd34d',
                                border: `1px solid ${avgQuality >= 80 ? 'rgba(16, 185, 129, 0.4)' : 'rgba(245, 158, 11, 0.35)'}`,
                              }}
                            >
                              Calidad: {avgQuality}/100
                            </span>
                          )}
                          {avgAlignment !== null && (
                            <span
                              style={{
                                fontSize: '11.5px',
                                fontWeight: 700,
                                padding: '3px 10px',
                                borderRadius: '20px',
                                background: avgAlignment >= 80 ? 'rgba(16, 185, 129, 0.2)' : 'rgba(245, 158, 11, 0.18)',
                                color: avgAlignment >= 80 ? '#34d399' : '#fcd34d',
                                border: `1px solid ${avgAlignment >= 80 ? 'rgba(16, 185, 129, 0.4)' : 'rgba(245, 158, 11, 0.35)'}`,
                              }}
                            >
                              Alineación: {avgAlignment}/100
                            </span>
                          )}
                        </>
                      );
                    })()}
                  </div>

                  {(() => {
                    const estimatedPages = accumulatedWorkbookWords > 0 ? Math.max(1, Math.round(accumulatedWorkbookWords / 450)) : 0;
                    return (
                      <h3 style={{ margin: '4px 0 6px', fontSize: '17px', fontWeight: 800, color: '#f8fafc', letterSpacing: '-0.01em' }}>
                        Libro de Texto Semestral Consolidado{estimatedPages > 0 ? ` (~${estimatedPages} págs. estimadas)` : ` (${totalWorkbookBlocks} Bloques)`}
                      </h3>
                    );
                  })()}
                  <p style={{ margin: 0, fontSize: '13px', color: '#cbd5e1', lineHeight: 1.5, maxWidth: '650px' }}>
                    {semestralReady && semestralThresholdMet
                      ? '¡Todos los bloques del semestre están generados y cumplen la meta macro oficial! Descarga el libro maestro unificado con numeración continua, índice consolidado y portadas oficiales institucionales.'
                      : semestralReady
                      ? `Todos los bloques han sido generados con un volumen de ${accumulatedWorkbookWords.toLocaleString('es-MX')} palabras (meta recomendada: ${macroTargetWords.toLocaleString('es-MX')}). La descarga del compendio unificado está disponible.`
                      : `Genera los libros individuales de cada bloque a continuación (${generatedWorkbookCount}/${totalWorkbookBlocks} listos). Al completar todos los bloques se desbloqueará la descarga del Libro Maestro Semestral.`}
                  </p>

                  {/* Detalle de palabras por bloque */}
                  <div style={{ marginTop: '10px', fontSize: '12px', color: '#cbd5e1', display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                    <span style={{ fontWeight: 700, color: '#93c5fd' }}>Volumen por bloque:</span>
                    <span suppressHydrationWarning>{blockWordCountDetails.join(' · ')}</span>
                    <span style={{
                      fontWeight: 700,
                      color: semestralThresholdMet ? '#34d399' : '#fcd34d',
                      background: semestralThresholdMet ? 'rgba(16, 185, 129, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                      padding: '2px 8px',
                      borderRadius: '10px',
                      border: semestralThresholdMet ? '1px solid rgba(16, 185, 129, 0.3)' : '1px solid rgba(245, 158, 11, 0.3)',
                    }}>
                      Total: {accumulatedWorkbookWords.toLocaleString('es-MX')} / {macroTargetWords.toLocaleString('es-MX')} palabras ({Math.min(100, Math.round((accumulatedWorkbookWords / (macroTargetWords || 1)) * 100))}%)
                    </span>
                  </div>
                </div>

                {/* Botones de Descarga Semestral */}
                <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                  {semestralReady ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'flex-start' }}>
                      {!semestralThresholdMet && (
                        <span style={{
                          fontSize: '11px',
                          fontWeight: 700,
                          color: '#f59e0b',
                          background: 'rgba(245, 158, 11, 0.15)',
                          border: '1px solid rgba(245, 158, 11, 0.3)',
                          padding: '2px 8px',
                          borderRadius: '6px',
                        }}>
                          ⚠️ Volumen parcial (&lt; {macroTargetWords.toLocaleString('es-MX')} palabras) — Descarga habilitada
                        </span>
                      )}
                      <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                        <a
                          href={`/api/docx/libro-semestral/${planning.id}`}
                          download
                          className="btn"
                          style={{
                            padding: '9px 16px',
                            fontSize: '13px',
                            fontWeight: 700,
                            background: 'linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%)',
                            color: '#ffffff',
                            borderRadius: '8px',
                            textDecoration: 'none',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '7px',
                            boxShadow: '0 4px 14px rgba(37, 99, 235, 0.4)',
                            border: '1px solid rgba(255, 255, 255, 0.2)',
                            transition: 'transform 0.15s, box-shadow 0.15s',
                          }}
                          title="Descargar Libro Maestro Semestral completo en Word (.docx)"
                        >
                          <Download size={15} /> Descargar Libro Completo (Word)
                        </a>
                        <a
                          href={`/api/pdf/libro-semestral/${planning.id}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn"
                          style={{
                            padding: '9px 16px',
                            fontSize: '13px',
                            fontWeight: 700,
                            background: 'linear-gradient(135deg, #dc2626 0%, #b91c1c 100%)',
                            color: '#ffffff',
                            borderRadius: '8px',
                            textDecoration: 'none',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '7px',
                            boxShadow: '0 4px 14px rgba(220, 38, 38, 0.4)',
                            border: '1px solid rgba(255, 255, 255, 0.2)',
                            transition: 'transform 0.15s, box-shadow 0.15s',
                          }}
                          title="Descargar o ver Libro Maestro Semestral completo en PDF (.pdf)"
                        >
                          <Download size={15} /> Descargar Libro Completo (PDF)
                        </a>
                        {canEditDocument && (
                          <a
                            href={`/api/sacrint/manifest/${planning.id}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn"
                            style={{
                              padding: '9px 14px',
                              fontSize: '12px',
                              fontWeight: 700,
                              background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                              color: '#ffffff',
                              borderRadius: '8px',
                              textDecoration: 'none',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '6px',
                              boxShadow: '0 4px 14px rgba(16, 185, 129, 0.4)',
                              border: '1px solid rgba(255, 255, 255, 0.2)',
                              transition: 'transform 0.15s, box-shadow 0.15s',
                            }}
                            title="Exportación avanzada: Manifiesto Institucional de Curso para SACRINT Nexus (.json)"
                          >
                            <Download size={14} /> Manifiesto SACRINT (JSON) <span style={{ fontSize: '9px', background: 'rgba(255,255,255,0.25)', padding: '1px 4px', borderRadius: '3px' }}>PRO</span>
                          </a>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: '8px', opacity: 0.5, cursor: 'not-allowed' }}>
                      <button
                        disabled
                        className="btn"
                        style={{
                          padding: '8px 14px',
                          fontSize: '12.5px',
                          fontWeight: 600,
                          background: 'rgba(255, 255, 255, 0.06)',
                          color: '#94a3b8',
                          border: '1px solid rgba(255, 255, 255, 0.1)',
                          borderRadius: '8px',
                          cursor: 'not-allowed',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                        }}
                      >
                        <Download size={14} /> Semestral Word ({generatedWorkbookCount}/{totalWorkbookBlocks})
                      </button>
                      <button
                        disabled
                        className="btn"
                        style={{
                          padding: '8px 14px',
                          fontSize: '12.5px',
                          fontWeight: 600,
                          background: 'rgba(255, 255, 255, 0.06)',
                          color: '#94a3b8',
                          border: '1px solid rgba(255, 255, 255, 0.1)',
                          borderRadius: '8px',
                          cursor: 'not-allowed',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                        }}
                      >
                        <Download size={14} /> Semestral PDF ({generatedWorkbookCount}/{totalWorkbookBlocks})
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {curricularBlocks.map((block, i) => {
                const seq = sequenceData[i];
                const hasSeq = Boolean(seq && seq.sessions && seq.sessions.length > 0);
                const isGenerating = generatingSeqBlock === i;
                const isEditing = editingSeqBlock === i;
                const isExpanded = expandedSeqBlock === i;
                const wbItem = blockWorkbooks[i];
                const calibratedBlockSessions: SecuenciaSesion[] =
                  hasSeq && block.activities.length > 0
                    ? partitionBlockSessionsByActivities(seq, block.activities).flatMap((slice) => slice.sessions)
                    : (seq?.sessions || []);
                const sessionsList: SecuenciaSesion[] = isEditing
                  ? (editedSessions[i] || calibratedBlockSessions)
                  : calibratedBlockSessions;

                const aperturaCount = sessionsList.filter(s => s.phase === 'Apertura').length;
                const desarrolloCount = sessionsList.filter(s => s.phase === 'Desarrollo').length;
                const cierreCount = sessionsList.filter(s => s.phase === 'Cierre').length;

                return (
                  <div
                    key={i}
                    style={{
                      border: '1px solid var(--c-border)',
                      borderRadius: '8px',
                      overflow: 'hidden',
                      background: 'var(--c-bg-surface)',
                    }}
                  >
                    {/* Block Header */}
                    <div
                      style={{
                        padding: '14px 18px',
                        background: i % 2 === 0 ? 'var(--c-bg-surface)' : 'var(--c-bg-elevated)',
                        borderBottom: isExpanded ? '1px solid var(--c-border)' : 'none',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: '12px',
                      }}
                    >
                      <div style={{ flex: 1, minWidth: '240px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: '15px', color: 'var(--c-accent-bright)' }}>
                            {block.title}
                          </strong>
                          <span style={{ fontSize: '12px', color: 'var(--c-text-muted)' }}>
                            ({block.hours} hrs. — <em style={{ color: 'var(--c-accent-bright)' }}>{block.methodology}</em>)
                          </span>
                        </div>

                        {/* Status Badge */}
                        <div style={{ marginTop: '6px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                          {hasSeq ? (
                            <span style={{ fontSize: '11.5px', background: 'rgba(16,185,129,0.15)', color: '#34d399', border: '1px solid rgba(16,185,129,0.3)', padding: '2px 8px', borderRadius: '12px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <CheckCircle size={13} /> Secuencia Didáctica Micro ({seq.sessions.length} sesiones de 50 min)
                            </span>
                          ) : (
                            <span style={{ fontSize: '11.5px', background: 'rgba(245,158,11,0.15)', color: '#fbbf24', border: '1px solid rgba(245,158,11,0.3)', padding: '2px 8px', borderRadius: '12px', fontWeight: 600 }}>
                              ⏳ Secuencia Micro Pendiente
                            </span>
                          )}

                          {wbItem?.workbook ? (
                            <span style={{ fontSize: '11.5px', background: 'rgba(16,185,129,0.15)', color: '#34d399', border: '1px solid rgba(16,185,129,0.3)', padding: '2px 8px', borderRadius: '12px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <BookOpen size={12} /> Libro de Bloque Listo
                            </span>
                          ) : wbItem?.generating ? (
                            <span style={{ fontSize: '11.5px', background: 'rgba(59,130,246,0.15)', color: '#60a5fa', border: '1px solid rgba(59,130,246,0.3)', padding: '2px 8px', borderRadius: '12px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <RefreshCw size={12} className="animate-spin" /> Generando Libro
                            </span>
                          ) : null}

                          {block.saberes && (
                            <span style={{ fontSize: '11px', color: 'var(--c-text-muted)' }}>
                              • Taxonomía 3 Saberes activa
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Header Actions */}
                      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                        {isGenerating ? (
                          <button
                            type="button"
                            disabled
                            className="btn animate-pulse-subtle"
                            style={{
                              padding: '6px 14px',
                              fontSize: '12px',
                              fontWeight: 700,
                              background: 'linear-gradient(135deg, #1e3a8a 0%, #2563eb 100%)',
                              color: '#ffffff',
                              border: '1px solid rgba(59, 130, 246, 0.5)',
                              borderRadius: '6px',
                              cursor: 'wait',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '8px',
                              boxShadow: '0 0 14px rgba(37, 99, 235, 0.45)',
                            }}
                          >
                            <span
                              className="spinner"
                              style={{
                                width: '13px',
                                height: '13px',
                                borderWidth: '2px',
                                borderColor: 'rgba(255, 255, 255, 0.3)',
                                borderTopColor: '#ffffff',
                                animation: 'spin 0.7s linear infinite',
                              }}
                            />
                            <span>Diseñando sesiones con IA…</span>
                            <span style={{ fontSize: '10.5px', opacity: 0.85, fontWeight: 500 }}>(espera ~15-20s)</span>
                          </button>
                        ) : confirmSeqRegen === i ? (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                            <span style={{ fontSize: '11px', color: '#fef08a' }}>¿Regenerar Bloque {i + 1}?</span>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmSeqRegen(null);
                                handleGenerateSecuencia(i);
                              }}
                              className="btn"
                              style={{ padding: '3px 8px', fontSize: '11px', fontWeight: 700, background: '#dc2626', color: '#fff', borderRadius: '4px' }}
                            >
                              Sí
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmSeqRegen(null)}
                              className="btn"
                              style={{ padding: '3px 8px', fontSize: '11px', background: 'rgba(255,255,255,0.12)', color: '#fff', borderRadius: '4px' }}
                            >
                              Cancelar
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              if (hasSeq) {
                                setConfirmSeqRegen(i);
                              } else {
                                handleGenerateSecuencia(i);
                              }
                            }}
                            className="btn"
                            style={{
                              padding: '6px 12px',
                              fontSize: '12px',
                              fontWeight: 600,
                              background: hasSeq ? 'var(--c-surface)' : 'linear-gradient(135deg, #1e40af 0%, #3b82f6 100%)',
                              color: hasSeq ? 'var(--c-text)' : '#fff',
                              border: hasSeq ? '1px solid var(--c-border)' : 'none',
                              borderRadius: '6px',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                            }}
                          >
                            <Zap size={13} /> {hasSeq ? '🔄 Regenerar Secuencia Didáctica' : '⚡ Generar Secuencia Didáctica'}
                          </button>
                        )}

                        {hasSeq && (
                          <button
                            type="button"
                            onClick={() => setExpandedSeqBlock(prev => prev === i ? null : i)}
                            className="btn"
                            style={{
                              padding: '6px 12px',
                              fontSize: '12px',
                              fontWeight: 600,
                              background: 'var(--c-bg-surface)',
                              border: '1px solid var(--c-border)',
                              borderRadius: '6px',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                            }}
                          >
                            {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                            {isExpanded ? 'Ocultar' : 'Ver Sesiones'}
                          </button>
                        )}
                      </div>
                    </div>

                    {/* ── CUADERNO DE TRABAJO ACTIVO POR BLOQUE (FASE 4) ── */}
                    <div
                      id={`workbook-card-${i}`}
                      style={{
                        margin: '12px 16px 14px',
                        padding: '14px 18px',
                        borderRadius: '10px',
                        background: wbItem?.workbook
                          ? 'linear-gradient(135deg, rgba(16, 185, 129, 0.08) 0%, rgba(30, 41, 59, 0.6) 100%)'
                          : wbItem?.generating
                          ? 'linear-gradient(135deg, rgba(59, 130, 246, 0.12) 0%, rgba(30, 41, 59, 0.6) 100%)'
                          : 'rgba(15, 23, 42, 0.5)',
                        border: wbItem?.workbook
                          ? '1px solid rgba(16, 185, 129, 0.35)'
                          : wbItem?.generating
                          ? '1px solid rgba(59, 130, 246, 0.4)'
                          : '1px solid rgba(59, 130, 246, 0.2)',
                        boxShadow: wbItem?.generating
                          ? '0 0 16px rgba(59, 130, 246, 0.2)'
                          : 'none',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                        <div style={{ flex: 1, minWidth: '260px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span
                              style={{
                                background: 'linear-gradient(135deg, #059669 0%, #047857 100%)',
                                color: '#fff',
                                fontSize: '11px',
                                fontWeight: 800,
                                padding: '2px 8px',
                                borderRadius: '4px',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                              }}
                            >
                              <BookOpen size={12} /> Libro de Bloque (35-80 págs)
                            </span>
                            <strong style={{ fontSize: '14px', color: '#f1f5f9' }}>
                              Cuaderno de Trabajo Activo · Bloque {i + 1} ({block.corteLabel})
                            </strong>

                            {wbItem?.workbook ? (
                              <>
                                <span
                                  style={{
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    padding: '2px 8px',
                                    borderRadius: '12px',
                                    background: 'rgba(16, 185, 129, 0.2)',
                                    color: '#34d399',
                                    border: '1px solid rgba(16, 185, 129, 0.4)',
                                  }}
                                >
                                  ✓ Generado (v{wbItem.version || 1}) · {wbItem.workbook.totalPages || (wbItem.workbook.missions?.length || 4) * 12} págs
                                </span>
                                {(() => {
                                  const isV3 = isWorkbookContractV3(wbItem.workbook);
                                  const counts = countSessionsWithAplicacionResuelta(wbItem.workbook);
                                  return (
                                    <span
                                      data-testid={`block-contract-badge-${i}`}
                                      style={{
                                        fontSize: '11px',
                                        fontWeight: 700,
                                        padding: '2px 8px',
                                        borderRadius: '12px',
                                        background: isV3 ? 'rgba(16, 185, 129, 0.16)' : 'rgba(245, 158, 11, 0.18)',
                                        color: isV3 ? '#34d399' : '#fbbf24',
                                        border: `1px solid ${isV3 ? 'rgba(16, 185, 129, 0.4)' : 'rgba(245, 158, 11, 0.4)'}`,
                                      }}
                                      title={
                                        isV3
                                          ? `Contrato Editorial v3 (${counts.withAplicacionResuelta}/${counts.total} sesiones con Caso Aplicado Resuelto)`
                                          : counts.withAplicacionResuelta > 0
                                            ? `Bloque mixto v2/v3 (${counts.withAplicacionResuelta}/${counts.total} sesiones con Caso Aplicado Resuelto). Regenera para completar Calidad v3.`
                                            : 'Libro en versión v2 (compatible para descarga, sin Caso Aplicado Resuelto v3)'
                                      }
                                    >
                                      {isV3
                                        ? 'Calidad v3'
                                        : counts.withAplicacionResuelta > 0
                                          ? `Mixto v2/v3 (${counts.withAplicacionResuelta}/${counts.total})`
                                          : 'Versión v2'}
                                    </span>
                                  );
                                })()}
                              </>
                            ) : wbItem?.generating ? (
                              <span
                                style={{
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  padding: '2px 8px',
                                  borderRadius: '12px',
                                  background: 'rgba(59, 130, 246, 0.2)',
                                  color: '#60a5fa',
                                  border: '1px solid rgba(59, 130, 246, 0.4)',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                }}
                              >
                                <RefreshCw size={11} className="animate-spin" /> Generando con IA...
                              </span>
                            ) : (
                              <span
                                style={{
                                  fontSize: '11px',
                                  fontWeight: 600,
                                  padding: '2px 8px',
                                  borderRadius: '12px',
                                  background: 'rgba(148, 163, 184, 0.15)',
                                  color: '#94a3b8',
                                  border: '1px solid rgba(148, 163, 184, 0.25)',
                                }}
                              >
                                ⏳ Pendiente
                              </span>
                            )}

                            {wbItem?.workbook &&
                              (wbItem.workbook.generationDurationMs !== undefined ||
                                wbItem.workbook.generationStartedAt) && (
                                <span
                                  title={showGenerationTelemetry
                                    ? `IA: ${wbItem.workbook.aiWords ?? wbItem.workbook.coverageReport?.aiWords ?? 0} palabras · Fallback: ${wbItem.workbook.fallbackWords ?? wbItem.workbook.coverageReport?.fallbackWords ?? 0} palabras`
                                    : undefined}
                                  style={{
                                    fontSize: '11px',
                                    fontWeight: 600,
                                    padding: '2px 8px',
                                    borderRadius: '12px',
                                    background: 'rgba(59, 130, 246, 0.12)',
                                    color: '#93c5fd',
                                    border: '1px solid rgba(59, 130, 246, 0.25)',
                                  }}
                                >
                                  <ElapsedTimer
                                    startedAt={wbItem.workbook.generationStartedAt}
                                    durationMs={wbItem.workbook.generationDurationMs}
                                    completedAt={wbItem.progress?.completedAt}
                                  />
                                  {showGenerationTelemetry &&
                                    wbItem.workbook.generationAttempts !== undefined && (
                                      <> · {wbItem.workbook.generationAttempts} intento{wbItem.workbook.generationAttempts === 1 ? '' : 's'}</>
                                    )}
                                </span>
                              )}

                            {wbItem?.workbook?.qualityScore !== undefined && (
                              <span
                                style={{
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  padding: '2px 7px',
                                  borderRadius: '12px',
                                  background: wbItem.workbook.qualityScore >= 80 ? 'rgba(16, 185, 129, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                                  color: wbItem.workbook.qualityScore >= 80 ? '#34d399' : '#fbbf24',
                                  border: `1px solid ${wbItem.workbook.qualityScore >= 80 ? 'rgba(16, 185, 129, 0.3)' : 'rgba(245, 158, 11, 0.3)'}`,
                                }}
                              >
                                Calidad: {wbItem.workbook.qualityScore}/100
                              </span>
                            )}

                            {showGenerationTelemetry && wbItem?.workbook && (() => {
                              const wb = wbItem.workbook;
                              const alignmentOk = wb.planningAlignment?.pass !== false;
                              const materialReview = blockMaterialReviews[i];
                              const materialsOk = !materialReview || materialReview.ok;

                              if (wb.qualityWarning && alignmentOk && materialsOk) {
                                return (
                                  <span
                                    title="Cerró dentro de la tolerancia editorial del 90% sin errores de alineación ni de materiales."
                                    style={{
                                      fontSize: '11px',
                                      fontWeight: 700,
                                      padding: '2px 7px',
                                      borderRadius: '12px',
                                      background: 'rgba(245, 158, 11, 0.15)',
                                      color: '#fbbf24',
                                      border: '1px solid rgba(245, 158, 11, 0.3)',
                                    }}
                                  >
                                    Tolerancia editorial
                                  </span>
                                );
                              }

                              if (!wb.qualityWarning && alignmentOk) {
                                return (
                                  <span
                                    title="Cumplió el mínimo de volumen al 100%."
                                    style={{
                                      fontSize: '11px',
                                      fontWeight: 700,
                                      padding: '2px 7px',
                                      borderRadius: '12px',
                                      background: 'rgba(16, 185, 129, 0.15)',
                                      color: '#34d399',
                                      border: '1px solid rgba(16, 185, 129, 0.3)',
                                    }}
                                  >
                                    Volumen 100%
                                  </span>
                                );
                              }

                              return null;
                            })()}

                            {wbItem?.workbook?.planningAlignment !== undefined && (
                              <span
                                style={{
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  padding: '2px 7px',
                                  borderRadius: '12px',
                                  background: wbItem.workbook.planningAlignment.pass ? 'rgba(16, 185, 129, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                                  color: wbItem.workbook.planningAlignment.pass ? '#34d399' : '#fbbf24',
                                  border: `1px solid ${wbItem.workbook.planningAlignment.pass ? 'rgba(16, 185, 129, 0.3)' : 'rgba(245, 158, 11, 0.3)'}`,
                                }}
                                title={wbItem.workbook.planningAlignment.summary}
                              >
                                Alineación: {wbItem.workbook.planningAlignment.score}/100
                              </span>
                            )}

                            {wbItem?.workbook && blockMaterialReviews[i] && (() => {
                              const matReview = blockMaterialReviews[i];
                              const isClean = matReview.ok && matReview.warnings.length === 0;
                              const isWarn = matReview.ok && matReview.warnings.length > 0;
                              const isError = !matReview.ok;
                              const bg = isClean
                                ? 'rgba(16, 185, 129, 0.15)'
                                : isWarn
                                  ? 'rgba(245, 158, 11, 0.15)'
                                  : 'rgba(244, 63, 94, 0.15)';
                              const fg = isClean ? '#34d399' : isWarn ? '#fbbf24' : '#fb7185';
                              const border = isClean
                                ? 'rgba(16, 185, 129, 0.3)'
                                : isWarn
                                  ? 'rgba(245, 158, 11, 0.3)'
                                  : 'rgba(244, 63, 94, 0.35)';
                              const label = isClean
                                ? 'Materiales: Verificados'
                                : isWarn
                                  ? `Materiales: ${matReview.warnings.length} advertencia${matReview.warnings.length === 1 ? '' : 's'}`
                                  : `Materiales: ${matReview.errors.length} error${matReview.errors.length === 1 ? '' : 'es'}`;
                              const issueList = (matReview.ok ? matReview.warnings : matReview.errors);
                              const tooltip = isClean
                                ? `Revisión determinista R1 aprobada (${matReview.score}/100)`
                                : issueList.map((iss) => `${iss.code}: ${iss.message}`).join('\n');

                              // Códigos reparables por PATCH sin regenerar el libro completo:
                              // S4 (rúbrica): pesos en workbook.evaluationSection.rubric
                              // S6 (deck/infografía): re-renderizados en memoria, no requieren IA
                              // S2 y S1 requieren regeneración completa (contenido derivado en exportación)
                              const REPARABLE_CODES = new Set([
                                'S4_RUBRIC_WEIGHT_SUM_MISMATCH', 'S4_RUBRIC_LEVEL_MISSING',
                                'S6_INVALID_SLIDE_COUNT', 'S6_PLACEHOLDER_IN_DECK',
                                'S6_EMPTY_SLIDE_CONTENT', 'S6_PLACEHOLDER_IN_INFOGRAPHIC',
                                'S6_INVALID_VISUAL_JSON',
                              ]);
                              const errorCodes = issueList.map((iss) => iss.code);
                              const allReparable = isError && errorCodes.length > 0 && errorCodes.every((c) => REPARABLE_CODES.has(c));
                              const anyError = isError || isWarn;

                              const handleBadgeClick = async () => {
                                if (!anyError) return;
                                if (allReparable) {
                                  // Reparación puntual: PATCH sin regenerar el libro completo
                                  const tid = toast.loading(`Reparando Bloque ${i + 1}…`);
                                  try {
                                    const res = await fetch(`/api/planeaciones/${planning.id}/libro-bloque`, {
                                      method: 'PATCH',
                                      headers: { 'Content-Type': 'application/json' },
                                      body: JSON.stringify({ blockIndex: i, repairCodes: errorCodes }),
                                    });
                                    const data = await res.json();
                                    if (res.ok && data.success) {
                                      toast.success(
                                        `✅ Bloque ${i + 1} reparado (v${data.version}): ${(data.repairs as string[]).join(' · ')}`,
                                        { id: tid, duration: 6000 }
                                      );
                                      // Recargar workbook actualizado
                                      window.location.reload();
                                    } else {
                                      toast.error(data.error || 'Error en la reparación', { id: tid });
                                    }
                                  } catch {
                                    toast.error('Error de red al reparar', { id: tid });
                                  }
                                } else {
                                  // Errores estructurales: regenerar libro completo
                                  toast(`El error requiere regenerar el Libro Bloque ${i + 1} completo.`, { icon: '⚠️' });
                                  handleGenerateWorkbook(i);
                                }
                              };

                              const isClickable = anyError && !wbItem.generating;
                              return (
                                <span
                                  role={isClickable ? 'button' : undefined}
                                  tabIndex={isClickable ? 0 : undefined}
                                  onClick={isClickable ? handleBadgeClick : undefined}
                                  onKeyDown={isClickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') handleBadgeClick(); } : undefined}
                                  style={{
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    padding: '2px 7px',
                                    borderRadius: '12px',
                                    background: bg,
                                    color: fg,
                                    border: `1px solid ${border}`,
                                    cursor: isClickable ? 'pointer' : 'default',
                                    userSelect: 'none',
                                    transition: 'opacity 0.15s, transform 0.1s',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                  }}
                                  title={
                                    isClickable
                                      ? `${tooltip}\n\n🔧 Clic para ${allReparable ? 'reparar automáticamente' : 'regenerar el libro'}`
                                      : tooltip
                                  }
                                >
                                  {isClickable && <span style={{ fontSize: '10px' }}>{allReparable ? '🔧' : '⚠️'}</span>}
                                  {label}
                                </span>
                              );
                            })()}
                          </div>

                          <p style={{ margin: '4px 0 0', fontSize: '12px', color: '#94a3b8', lineHeight: 1.4 }}>
                            Incluye 4 misiones didácticas completas, retos escalonados, renglones caligráficos, tablas vacías, código/diagramas y evaluación NEM.
                          </p>
                        </div>

                        {/* Acciones del Bloque */}
                        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                          {wbItem?.workbook ? (
                            <>
                              <button
                                type="button"
                                data-testid={`btn-preview-workbook-block-${i}`}
                                onClick={() => setPreviewWorkbookBlock(i)}
                                className="btn"
                                style={{
                                  padding: '6px 12px',
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  background: 'rgba(99, 102, 241, 0.18)',
                                  border: '1px solid rgba(129, 140, 248, 0.4)',
                                  color: '#c7d2fe',
                                  borderRadius: '6px',
                                  cursor: 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  transition: 'all 0.15s',
                                }}
                                title="Ver vista previa de sesiones y Caso Aplicado Resuelto del bloque"
                              >
                                <Eye size={13} /> Vista Previa
                              </button>

                              <a
                                href={`/api/docx/libro-bloque/${planning.id}?blockIndex=${i}`}
                                download
                                className="btn"
                                style={{
                                  padding: '6px 12px',
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  background: 'rgba(37, 99, 235, 0.2)',
                                  border: '1px solid rgba(59, 130, 246, 0.4)',
                                  color: '#93c5fd',
                                  borderRadius: '6px',
                                  textDecoration: 'none',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  transition: 'all 0.15s',
                                }}
                                title="Descargar libro del bloque en Word (.docx)"
                              >
                                <Download size={13} /> Word (.docx)
                              </a>

                              <a
                                href={`/api/pdf/libro-bloque/${planning.id}?blockIndex=${i}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="btn"
                                style={{
                                  padding: '6px 12px',
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  background: 'rgba(239, 68, 68, 0.18)',
                                  border: '1px solid rgba(239, 68, 68, 0.4)',
                                  color: '#f87171',
                                  borderRadius: '6px',
                                  textDecoration: 'none',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  transition: 'all 0.15s',
                                }}
                                title="Descargar o ver libro del bloque en PDF (.pdf)"
                              >
                                <Download size={13} /> PDF (.pdf)
                              </a>

                              <button
                                type="button"
                                onClick={() => handleSyncSuite(i)}
                                disabled={syncingSuite === i}
                                className="btn"
                                style={{
                                  padding: '6px 12px',
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  background: 'rgba(16, 185, 129, 0.18)',
                                  border: '1px solid rgba(16, 185, 129, 0.4)',
                                  color: '#6ee7b7',
                                  borderRadius: '6px',
                                  cursor: 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  transition: 'all 0.15s',
                                }}
                                title={`Sincronizar ${block.hours} Planes de Clase y recursos didácticos`}
                              >
                                <FileText size={13} /> {syncingSuite === i ? '⏳ Sincronizando Planes…' : `📑 Sincronizar Planes de Clase (${block.hours} Planes)`}
                              </button>

                              {confirmWbRegen === i ? (
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                                  <span style={{ fontSize: '11px', color: '#fef08a' }}>¿Regenerar Libro Bloque {i + 1}?</span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setConfirmWbRegen(null);
                                      handleGenerateWorkbook(i);
                                    }}
                                    className="btn"
                                    style={{ padding: '3px 8px', fontSize: '11px', fontWeight: 700, background: '#dc2626', color: '#fff', borderRadius: '4px' }}
                                  >
                                    Sí
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmWbRegen(null)}
                                    className="btn"
                                    style={{ padding: '3px 8px', fontSize: '11px', background: 'rgba(255,255,255,0.12)', color: '#fff', borderRadius: '4px' }}
                                  >
                                    Cancelar
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmWbRegen(i)}
                                  disabled={wbItem.generating}
                                  className="btn"
                                style={{
                                  padding: '6px 10px',
                                  fontSize: '11.5px',
                                  fontWeight: 600,
                                  background: 'rgba(255, 255, 255, 0.06)',
                                  border: '1px solid rgba(255, 255, 255, 0.15)',
                                  color: '#94a3b8',
                                  borderRadius: '6px',
                                  cursor: 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                }}
                                title="Volver a generar este libro de bloque con IA"
                              >
                                <RefreshCw size={12} /> Regenerar Libro Bloque {i + 1}
                              </button>
                            )}
                          </>
                        ) : (
                            <button
                              type="button"
                              onClick={() => handleGenerateWorkbook(i)}
                              disabled={wbItem?.generating}
                              className="btn"
                              style={{
                                padding: '7px 14px',
                                fontSize: '12.5px',
                                fontWeight: 700,
                                background: wbItem?.generating
                                  ? 'rgba(59, 130, 246, 0.3)'
                                  : 'linear-gradient(135deg, #059669 0%, #2563eb 100%)',
                                color: '#ffffff',
                                border: 'none',
                                borderRadius: '6px',
                                cursor: wbItem?.generating ? 'not-allowed' : 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                boxShadow: wbItem?.generating ? 'none' : '0 3px 10px rgba(5, 150, 105, 0.35)',
                                transition: 'all 0.15s',
                              }}
                            >
                              {wbItem?.generating ? (
                                <>
                                  <RefreshCw size={13} className="animate-spin" /> Generando...
                                </>
                              ) : (
                                <>
                                  <Zap size={13} /> Generar Libro de Bloque (IA)
                                </>
                              )}
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Aviso de actualización v2 → v3 (PR 4.7.3: no bloquea descargas v2, guía actualización) */}
                      {wbItem?.workbook && !wbItem.generating && !isWorkbookContractV3(wbItem.workbook) && (
                        <div
                          data-testid={`banner-upgrade-v3-block-${i}`}
                          style={{
                            marginTop: '10px',
                            padding: '9px 12px',
                            borderRadius: '8px',
                            background: 'rgba(245, 158, 11, 0.12)',
                            border: '1px solid rgba(245, 158, 11, 0.35)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            flexWrap: 'wrap',
                            gap: '10px',
                          }}
                        >
                          <span style={{ fontSize: '12px', color: '#fde68a', lineHeight: 1.4 }}>
                            <strong>Versión v2 (legado):</strong> Puedes seguir descargando este libro o actualizarlo a{' '}
                            <strong>Calidad Editorial v3</strong> para incluir el <em>Caso Aplicado Resuelto</em> y verificación semántica.
                          </span>
                          <button
                            type="button"
                            data-testid={`btn-upgrade-v3-block-${i}`}
                            onClick={() => handleGenerateWorkbook(i)}
                            className="btn"
                            style={{
                              padding: '5px 12px',
                              fontSize: '12px',
                              fontWeight: 700,
                              borderRadius: '6px',
                              background: 'linear-gradient(135deg, #059669 0%, #0d9488 100%)',
                              color: '#ffffff',
                              border: 'none',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                            }}
                            title="Regenerar este bloque bajo Calidad Editorial v3"
                          >
                            <Sparkles size={13} /> Actualizar a v3
                          </button>
                        </div>
                      )}

                      {/* Barra de progreso en vivo durante la generación */}
                      {wbItem?.generating && (
                        <div style={{ marginTop: '12px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px', fontSize: '11.5px' }}>
                            <span style={{ color: '#93c5fd', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                              <RefreshCw size={12} className="animate-spin text-blue-400" />
                              {showGenerationTelemetry && wbItem.progress?.nextRetryAt ? (
                                <RetryCountdown nextRetryAt={wbItem.progress.nextRetryAt} />
                              ) : (
                                wbItem.progress?.currentStep || 'Escribiendo misiones didácticas con IA...'
                              )}
                            </span>
                            <span style={{ color: '#60a5fa', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                              {wbItem.progress?.percent || 15}%
                              {showGenerationTelemetry && (
                                <>· Intento {Math.min(8, wbItem.progress?.attempts ?? 1)}/8</>
                              )}
                              <ElapsedTimer startedAt={wbItem.progress?.startedAt} />
                            </span>
                          </div>
                          <div
                            style={{
                              height: '8px',
                              background: 'rgba(255, 255, 255, 0.1)',
                              borderRadius: '4px',
                              overflow: 'hidden',
                            }}
                          >
                            <div
                              style={{
                                height: '100%',
                                width: `${Math.max(5, Math.min(100, wbItem.progress?.percent || 15))}%`,
                                background: 'linear-gradient(90deg, #3b82f6 0%, #8b5cf6 50%, #10b981 100%)',
                                borderRadius: '4px',
                                transition: 'width 0.4s ease-in-out',
                              }}
                            />
                          </div>
                        </div>
                      )}

                      {/* Mensaje de error si falla */}
                      {wbItem?.error && (
                        <div
                          style={{
                            marginTop: '10px',
                            padding: '8px 12px',
                            background: 'rgba(239, 68, 68, 0.15)',
                            border: '1px solid rgba(239, 68, 68, 0.35)',
                            borderRadius: '6px',
                            color: '#f87171',
                            fontSize: '12px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                          }}
                        >
                          <AlertTriangle size={14} />
                          <span>{wbItem.error}</span>
                          <button
                            onClick={() => handleGenerateWorkbook(i)}
                            style={{
                              marginLeft: 'auto',
                              background: 'none',
                              border: 'underline',
                              color: '#fca5a5',
                              cursor: 'pointer',
                              fontSize: '11px',
                              fontWeight: 600,
                            }}
                          >
                            Reintentar
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Block Body Content */}
                    {isExpanded && (
                      <div style={{ padding: '16px 18px', background: 'var(--c-bg-surface)' }}>
                        {/* Feedback message banner */}
                        {seqMessage && seqMessage.block === i && (
                          <div
                            style={{
                              padding: '10px 14px',
                              borderRadius: '6px',
                              marginBottom: '14px',
                              fontSize: '13px',
                              background: seqMessage.type === 'success' ? 'rgba(16,185,129,0.15)' : 'rgba(244,63,94,0.15)',
                              color: seqMessage.type === 'success' ? '#34d399' : '#fb7185',
                              border: `1px solid ${seqMessage.type === 'success' ? 'rgba(16,185,129,0.3)' : 'rgba(244,63,94,0.3)'}`,
                            }}
                          >
                            {seqMessage.text}
                          </div>
                        )}

                        {hasSeq ? (
                          <>
                            {/* Summary & Edit Toolbar */}
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
                              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                <span style={{ fontSize: '11px', background: 'rgba(3,105,161,0.15)', color: '#38bdf8', padding: '2px 8px', borderRadius: '10px', fontWeight: 600, border: '1px solid rgba(56,189,248,0.3)' }}>
                                  Apertura: {aperturaCount} ses.
                                </span>
                                <span style={{ fontSize: '11px', background: 'rgba(21,128,61,0.15)', color: '#4ade80', padding: '2px 8px', borderRadius: '10px', fontWeight: 600, border: '1px solid rgba(74,222,128,0.3)' }}>
                                  Desarrollo: {desarrolloCount} ses.
                                </span>
                                <span style={{ fontSize: '11px', background: 'rgba(126,34,206,0.15)', color: '#c084fc', padding: '2px 8px', borderRadius: '10px', fontWeight: 600, border: '1px solid rgba(192,132,252,0.3)' }}>
                                  Cierre: {cierreCount} ses.
                                </span>
                                <span style={{ fontSize: '11px', color: 'var(--c-text-muted)', alignSelf: 'center' }}>
                                  Total: {sessionsList.length} sesiones de 50 min
                                </span>
                              </div>

                              <div>
                                {isEditing ? (
                                  <div style={{ display: 'flex', gap: '6px' }}>
                                    <button
                                      type="button"
                                      onClick={() => handleSaveSecuencia(i)}
                                      className="btn btn-primary"
                                      style={{ padding: '5px 12px', fontSize: '12px', fontWeight: 600, background: '#16a34a', border: 'none', color: '#fff', borderRadius: '5px', cursor: 'pointer' }}
                                    >
                                      💾 Guardar Cambios
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setEditingSeqBlock(null)}
                                      className="btn"
                                      style={{ padding: '5px 10px', fontSize: '12px', background: 'var(--c-bg-surface)', border: '1px solid var(--c-border)', color: 'var(--c-text-muted)', borderRadius: '5px', cursor: 'pointer' }}
                                    >
                                      Cancelar
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => handleStartEdit(i)}
                                    className="btn"
                                    style={{ padding: '5px 12px', fontSize: '12px', fontWeight: 600, background: 'var(--c-bg-surface)', border: '1px solid var(--c-border)', color: 'var(--c-text)', borderRadius: '5px', cursor: 'pointer' }}
                                  >
                                    ✏️ Editar Sesiones
                                  </button>
                                )}
                              </div>
                            </div>

                            {/* Sessions Table */}
                            <div style={{ overflowX: 'auto' }}>
                              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12.5px' }}>
                                <thead>
                                  <tr style={{ background: 'var(--c-bg-elevated)', color: 'var(--c-text)', borderBottom: '1px solid var(--c-border)' }}>
                                    <th style={{ padding: '8px 10px', textAlign: 'center', width: '90px' }}>Sesión / Fase</th>
                                    <th style={{ padding: '8px 10px', textAlign: 'left', minWidth: '180px' }}>Título Situado</th>
                                    <th style={{ padding: '8px 10px', textAlign: 'left', minWidth: '220px' }}>Rol del Docente</th>
                                    <th style={{ padding: '8px 10px', textAlign: 'left', minWidth: '220px' }}>Rol del Estudiante</th>
                                    <th style={{ padding: '8px 10px', textAlign: 'left', minWidth: '160px' }}>Evidencia Formativa</th>
                                    <th style={{ padding: '8px 10px', textAlign: 'left', minWidth: '140px' }}>Evaluación</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {sessionsList.map((s, sIdx) => {
                                    const phaseColor =
                                      s.phase === 'Apertura'
                                        ? { bg: '#e0f2fe', text: '#0369a1', border: '#bae6fd' }
                                        : s.phase === 'Cierre'
                                        ? { bg: '#f3e8ff', text: '#7e22ce', border: '#e9d5ff' }
                                        : { bg: '#dcfce7', text: '#15803d', border: '#86efac' };

                                    return (
                                      <tr
                                        key={sIdx}
                                        style={{
                                          background: sIdx % 2 === 0 ? 'var(--c-bg-surface)' : 'var(--c-bg-elevated)',
                                          borderBottom: '1px solid var(--c-border)',
                                        }}
                                      >
                                        <td style={{ padding: '8px 10px', textAlign: 'center', verticalAlign: 'top' }}>
                                          <div style={{ fontWeight: 700, fontSize: '12px' }}>S{s.sessionNum}</div>
                                          <span
                                            style={{
                                              display: 'inline-block',
                                              marginTop: '4px',
                                              fontSize: '10px',
                                              padding: '1px 6px',
                                              borderRadius: '10px',
                                              fontWeight: 600,
                                              background: phaseColor.bg,
                                              color: phaseColor.text,
                                              border: `1px solid ${phaseColor.border}`,
                                            }}
                                          >
                                            {s.phase}
                                          </span>
                                        </td>
                                        <td style={{ padding: '8px 10px', verticalAlign: 'top' }}>
                                          {isEditing ? (
                                            <input
                                              type="text"
                                              value={s.title}
                                              onChange={(e) => handleUpdateEditedSession(i, sIdx, 'title', e.target.value)}
                                              style={{ width: '100%', fontSize: '12px', padding: '4px 6px', borderRadius: '4px', border: '1px solid var(--c-border)' }}
                                            />
                                          ) : (
                                            <span style={{ fontWeight: 600, color: 'var(--c-accent-bright)' }}>{s.title}</span>
                                          )}
                                        </td>
                                        <td style={{ padding: '8px 10px', verticalAlign: 'top' }}>
                                          {isEditing ? (
                                            <textarea
                                              value={s.teachingActivity}
                                              rows={2}
                                              onChange={(e) => handleUpdateEditedSession(i, sIdx, 'teachingActivity', e.target.value)}
                                              style={{ width: '100%', fontSize: '12px', padding: '4px 6px', borderRadius: '4px', border: '1px solid var(--c-border)' }}
                                            />
                                          ) : (
                                            <span style={{ lineHeight: 1.4, color: 'var(--c-text-2)' }}>{s.teachingActivity}</span>
                                          )}
                                        </td>
                                        <td style={{ padding: '8px 10px', verticalAlign: 'top' }}>
                                          {isEditing ? (
                                            <textarea
                                              value={s.learningActivity}
                                              rows={2}
                                              onChange={(e) => handleUpdateEditedSession(i, sIdx, 'learningActivity', e.target.value)}
                                              style={{ width: '100%', fontSize: '12px', padding: '4px 6px', borderRadius: '4px', border: '1px solid var(--c-border)' }}
                                            />
                                          ) : (
                                            <span style={{ lineHeight: 1.4, color: 'var(--c-text)' }}>{s.learningActivity}</span>
                                          )}
                                        </td>
                                        <td style={{ padding: '8px 10px', verticalAlign: 'top' }}>
                                          {isEditing ? (
                                            <input
                                              type="text"
                                              value={s.evidence || ''}
                                              onChange={(e) => handleUpdateEditedSession(i, sIdx, 'evidence', e.target.value)}
                                              style={{ width: '100%', fontSize: '12px', padding: '4px 6px', borderRadius: '4px', border: '1px solid var(--c-border)' }}
                                            />
                                          ) : (
                                            <span style={{ fontSize: '11.5px', color: 'var(--c-text-muted)' }}>{s.evidence || '—'}</span>
                                          )}
                                        </td>
                                        <td style={{ padding: '8px 10px', verticalAlign: 'top' }}>
                                          {isEditing ? (
                                            <input
                                              type="text"
                                              value={s.evaluation || ''}
                                              onChange={(e) => handleUpdateEditedSession(i, sIdx, 'evaluation', e.target.value)}
                                              style={{ width: '100%', fontSize: '12px', padding: '4px 6px', borderRadius: '4px', border: '1px solid var(--c-border)' }}
                                            />
                                          ) : (
                                            <span style={{ fontSize: '11.5px', color: 'var(--c-text-muted)' }}>{s.evaluation || 'Formativa continua'}</span>
                                          )}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </>
                        ) : (
                          <div style={{ textAlign: 'center', padding: '24px 16px', background: 'var(--c-bg-surface)', borderRadius: '8px', border: '1px dashed var(--c-border-accent)' }}>
                            <p style={{ fontWeight: 600, color: 'var(--c-accent-bright)', marginBottom: '6px' }}>
                              ⚡ Secuencia Didáctica Micro no generada para este bloque
                            </p>
                            <p style={{ fontSize: '13px', color: 'var(--c-text-muted)', maxWidth: '520px', margin: '0 auto', lineHeight: 1.5 }}>
                              Usa el botón <strong>&quot;Generar Secuencia (IA)&quot;</strong> en el encabezado del bloque para generar las {block.hours} sesiones de 50 minutos con momentos didácticos (Apertura, Desarrollo, Cierre).
                            </p>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <WorkbookPreviewModal
            isOpen={previewWorkbookBlock !== null && Boolean(blockWorkbooks[previewWorkbookBlock]?.workbook)}
            onClose={() => setPreviewWorkbookBlock(null)}
            workbook={previewWorkbookBlock !== null ? (blockWorkbooks[previewWorkbookBlock]?.workbook ?? null) : null}
            blockNumber={(previewWorkbookBlock ?? 0) + 1}
            uacName={planning.uacName}
            isUpgrading={previewWorkbookBlock !== null ? Boolean(blockWorkbooks[previewWorkbookBlock]?.generating) : false}
            onRequestUpgradeToV3={
              previewWorkbookBlock !== null
                ? () => {
                    const targetBlock = previewWorkbookBlock;
                    void handleGenerateWorkbook(targetBlock);
                  }
                : undefined
            }
          />
        </div>
  );
}
