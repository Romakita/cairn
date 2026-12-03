// Carte de progression d'une destination (spec `backup` modifiée) : phase en cours parmi préparation, comptage, copie,
// finalisation, terminé ; compteurs visibles pendant tout le comptage ; copie « dossier n sur N » ; étapes de la
// finalisation ; puis le résultat (version, fichiers et octets transférés, avertissements, journal).
import { Check, Circle, Cpu, FileUp, FolderSearch } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import type { DestinationProgress, FinishStepProgress } from "../../../core/backup/progress.ts";
import { Fmt } from "../../../core/format.ts";
import { t } from "../../../core/l10n.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MiddleText } from "../../ui/MiddleText.tsx";
import { OrbitRing } from "../../ui/OrbitRing.tsx";
import { ProgressBar } from "../../ui/ProgressBar.tsx";
import { Spinner } from "../../ui/Spinner.tsx";
import { WorkerRow } from "../../ui/WorkerRow.tsx";
import {
  copyRowDetail,
  copyRowLabel,
  copySummary,
  copyWorkerDetail,
  copyWorkerLabel,
  counterLabel,
  countingLine,
  finishStepLabel,
  partLine,
  phaseStates,
  progressFraction,
  progressTitle,
  SHOWN_PHASES,
} from "./model.ts";
import styles from "./ProgressCard.module.css";

/** Heure courante rafraîchie chaque seconde tant que `active` (durée de la liste en cours). */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function percentLabel(fraction: number): string {
  return Fmt.percent(fraction, 1, 0);
}

function Ring({ fraction }: { fraction: number | undefined }) {
  // L'arc tourne pendant toute la sauvegarde ; le pourcentage n'apparaît que lorsqu'il peut être calculé.
  return (
    <OrbitRing>
      {fraction !== undefined && <span className={styles.ringValue}>{percentLabel(fraction)}</span>}
    </OrbitRing>
  );
}

/** Étapes en haut de la carte : pastille (coche, ou numéro) et nom dessous, reliées par un trait rempli jusqu'à
 * l'étape en cours. */
function Phases({ progress }: { progress: DestinationProgress }) {
  const states = phaseStates(progress);
  return (
    <ol className={styles.phases} aria-label={t("backup.ui.phases")}>
      {SHOWN_PHASES.map((phase, i) => (
        <li
          key={phase}
          className={styles.phase}
          data-state={states[phase]}
          aria-current={states[phase] === "current" ? "step" : undefined}
        >
          {i > 0 && <span className={styles.phaseLine} aria-hidden="true" />}
          <span className={styles.phaseMark} aria-hidden="true">
            {states[phase] === "done" ? <Icon icon={Check} size={14} /> : i + 1}
          </span>
          <span className={styles.phaseLabel}>{t(`backup.ui.phase.${phase}`)}</span>
        </li>
      ))}
    </ol>
  );
}

function FinishSteps({ steps }: { steps: FinishStepProgress[] }) {
  return (
    <ul className={styles.steps}>
      {steps
        .filter((s) => s.status !== "skipped")
        .map((s) => (
          <li key={s.id} className={styles.step} data-status={s.status}>
            <span className={styles.stepIcon}>
              {s.status === "done" ? (
                <Icon icon={Check} size={14} label={t("backup.worker.done")} />
              ) : s.status === "running" ? (
                <Spinner size="small" />
              ) : (
                <Icon icon={Circle} size={12} />
              )}
            </span>
            <span className={styles.stepText}>
              <span className={styles.stepLabel}>{finishStepLabel(s)}</span>
              {s.status === "running" && s.current && <MiddleText text={s.current} className={styles.mono} />}
            </span>
            {s.status === "running" && s.percent !== null && (
              <span className={styles.stepPercent}>{Fmt.percent(s.percent, 100, 0)}</span>
            )}
          </li>
        ))}
    </ul>
  );
}

export interface ProgressCardProps {
  progress: DestinationProgress;
  /** Nom affiché de la destination. */
  label: string;
  /** Nom de la destination dont la copie est en cours (carte en attente). */
  copyingTo: string | null;
}

/** Carte de progression d'une destination en cours. */
export function ProgressCard({ progress: p, label, copyingTo }: ProgressCardProps) {
  const now = useNow(p.copy?.listing === true);
  const fraction = progressFraction(p);
  const counting = p.counting !== null && !p.counting.done;
  const copying = p.copy !== null && p.finishing === null;
  const copyState = p.copy;
  let summary: string | null = null;
  let detail: string | null = null;
  if (p.phase === "waiting") {
    summary = copyingTo ? t("backup.queued", copyingTo) : t("backup.preparing");
  } else if (p.phase === "preparing") {
    summary = p.preparing ? t(p.preparing.key, ...p.preparing.args) : t("backup.preparing");
  } else if (p.phase === "finishing") {
    summary = p.copy ? t("backup.ui.copied_total", Fmt.count(p.copy.files), Fmt.bytes(p.copy.bytes)) : null;
  } else if (copying) {
    summary = copySummary(p);
    detail = p.copy ? partLine(p.copy) : null;
  }
  // Destination en attente de son tour : une ligne, sans étapes ni grand anneau ; la carte complète apparaît quand
  // sa copie commence.
  if (p.phase === "waiting") {
    return (
      <section
        className={`${styles.card} ${styles.compact}`}
        aria-label={t("backup.ui.progress_of", label)}
        data-phase={p.phase}
      >
        <OrbitRing size={22} stroke={3} />
        <span className={styles.compactLabel}>{label}</span>
        {summary && <MiddleText text={summary} className={styles.compactSummary} />}
      </section>
    );
  }
  return (
    <section className={styles.card} aria-label={t("backup.ui.progress_of", label)} data-phase={p.phase}>
      <Phases progress={p} />
      <div className={styles.top}>
        <Ring fraction={fraction} />
        <div className={styles.main}>
          <div className={styles.titleLine}>
            <h3 className={styles.title}>{progressTitle(p)}</h3>
            <span className={styles.destination}>{label}</span>
          </div>
          <ProgressBar value={fraction ?? (p.phase === "preparing" ? 0 : undefined)} label={progressTitle(p)} />
          {/* Une seule ligne, coupée au milieu : un long chemin ne doit pas faire grandir la carte. */}
          {summary && <MiddleText text={summary} className={styles.summary} />}
          {detail && <MiddleText text={detail} className={styles.detail} />}
          {counting && (
            <p className={styles.counting}>
              <Icon icon={FolderSearch} size={14} />
              {countingLine(p)}
            </p>
          )}
        </div>
      </div>
      {copying && copyState && (
        <div className={styles.workers}>
          {copyState.workers.length > 0 && !copyState.restoring ? (
            // Un rsync de copie par ligne (jusqu'à 4 en parallèle), dans l'ordre des dossiers.
            copyState.workers.map((w, i) => (
              <Fragment key={w.folderIndex}>
                {i > 0 && <div className={styles.divider} />}
                <WorkerRow
                  icon={FileUp}
                  label={copyWorkerLabel(copyState, w)}
                  detail={copyWorkerDetail(w, now)}
                  done={false}
                  stateLabel={t("backup.ui.in_progress")}
                />
              </Fragment>
            ))
          ) : (
            <WorkerRow
              icon={FileUp}
              label={copyRowLabel(copyState)}
              detail={copyRowDetail(copyState, now)}
              done={false}
              stateLabel={t("backup.ui.in_progress")}
            />
          )}
          {counting &&
            (p.counting?.counters ?? []).map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: un compteur par rang, fixe pendant le comptage.
              <Fragment key={i}>
                <div className={styles.divider} />
                <WorkerRow
                  icon={Cpu}
                  label={counterLabel(i, c.folder, c.found)}
                  detail={c.done ? t("backup.worker.done") : c.current || t("backup.ui.listing_short")}
                  done={c.done}
                  stateLabel={c.done ? t("backup.worker.done") : t("backup.ui.in_progress")}
                />
              </Fragment>
            ))}
        </div>
      )}
      {p.phase === "finishing" && p.finishing && (
        <div className={styles.workers}>
          <FinishSteps steps={p.finishing} />
        </div>
      )}
    </section>
  );
}
