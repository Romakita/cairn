import type { CSSProperties, ReactNode } from "react";
import styles from "./OrbitRing.module.css";

export interface OrbitRingProps {
  /** Diamètre en px. */
  size?: number;
  /** Épaisseur de l'arc en px. */
  stroke?: number;
  /** Contenu du centre (pourcentage) ; rien quand l'avancement ne peut pas être calculé. */
  children?: ReactNode;
}

/**
 * Anneau d'activité : un fin cercle et un arc bleu à traîne dégradée qui tourne tant que l'opération dure, avec au
 * centre le pourcentage quand il est connu. L'arc tourne aussi sans pourcentage (préparation, comptage).
 */
export function OrbitRing({ size = 84, stroke = 6, children }: OrbitRingProps) {
  const style = { "--orbit-size": `${size}px`, "--orbit-stroke": `${stroke}px` } as CSSProperties;
  return (
    <div className={styles.root} style={style}>
      <span className={styles.track} aria-hidden="true" />
      <span className={styles.orbit} aria-hidden="true" />
      {children !== undefined && children !== null && <span className={styles.center}>{children}</span>}
    </div>
  );
}
