import type { ReactNode } from "react";
import { Fmt } from "../../core/format.ts";
import styles from "./EmptyState.module.css";
import { Icon, type LucideIcon } from "./Icon.tsx";
import { OrbitRing } from "./OrbitRing.tsx";

export interface EmptyStateProps {
  /** Grande icône (39) ; ignorée quand `busy`. */
  icon?: LucideIcon;
  /**
   * Opération en cours (analyse, recensement, mesure…) : même présentation que l'analyse du stockage, le titre puis le
   * grand anneau d'activité, qui tourne tant que l'opération dure.
   */
  busy?: boolean;
  /** Avancement (0…1) d'une opération `busy`, affiché au centre de l'anneau ; absent : l'anneau tourne seul. */
  progress?: number;
  heading: string;
  /** Texte d'explication, ou détail de l'opération (chemin courant…). */
  children?: ReactNode;
  /** Boutons sous le texte (action principale en dernier). */
  actions?: ReactNode;
}

/** État vide ou opération en cours d'une page (« Rien d'analysé », « Analyse de … ») : centré, sans carte. */
export function EmptyState({ icon, busy = false, progress, heading, children, actions }: EmptyStateProps) {
  if (busy) {
    return (
      <div className={`${styles.root} ${styles.busy}`} aria-busy="true">
        <h2 className={styles.busyTitle}>{heading}</h2>
        <OrbitRing size={168} stroke={8}>
          {progress !== undefined && (
            <span className={styles.percent}>{Fmt.percent(Math.min(Math.max(progress, 0), 1), 1, 0)}</span>
          )}
        </OrbitRing>
        {children && <div className={styles.text}>{children}</div>}
        {actions && <div className={styles.actions}>{actions}</div>}
      </div>
    );
  }
  return (
    <div className={styles.root}>
      <span className={styles.icon}>{icon && <Icon icon={icon} size={39} />}</span>
      <h2 className={styles.title}>{heading}</h2>
      {children && <div className={styles.text}>{children}</div>}
      {actions && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}
