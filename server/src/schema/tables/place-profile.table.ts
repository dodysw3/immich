import {
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  Index,
  PrimaryGeneratedColumn,
  Table,
  UpdateDateColumn,
  type Generated,
  type Timestamp,
} from '@immich/sql-tools';
import { UpdateIdColumn, UpdatedAtTrigger } from 'src/decorators.js';
import { UserTable } from 'src/schema/tables/user.table.js';

// A user-curated place ("Mbah Cirebon House"): a set of exemplar photos of one
// physical place plus a searchable fingerprint derived from them. Vectors are
// never materialized here — the centroid is computed at query time from the
// exemplars' current smart_search embeddings, so CLIP model changes and
// exemplar edits need no staleness markers on this row.
@UpdatedAtTrigger('place_profile_updatedAt')
@Index({ columns: ['ownerId'] })
@Table('place_profile')
export class PlaceProfileTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  ownerId!: string;

  @Column({ type: 'text' })
  name!: string;

  /** LLM-written fingerprint of the exemplars' overlapping visual characteristics; null until generated. */
  @Column({ type: 'text', nullable: true })
  descriptorText!: string | null;

  /** Short visual keywords from the descriptor, embedded and token-searched alongside the fingerprint. */
  @Column({ type: 'jsonb', nullable: true })
  descriptorKeywords!: string[] | null;

  // none | pending | ready | failed
  @Column({ type: 'text', default: 'none' })
  descriptorStatus!: Generated<string>;

  // vision | text — how the current descriptorText was produced
  @Column({ type: 'text', nullable: true })
  descriptorMode!: string | null;

  @Column({ type: 'text', nullable: true })
  descriptorError!: string | null;

  /** Exemplars changed since descriptorText was written; the text no longer covers all of them. */
  @Column({ type: 'boolean', default: false })
  descriptorStale!: Generated<boolean>;

  /** Place pin used by apply-location; derived from exemplar GPS or set manually. */
  @Column({ type: 'real', nullable: true })
  latitude!: number | null;

  @Column({ type: 'real', nullable: true })
  longitude!: number | null;

  // manual | exemplars
  @Column({ type: 'text', nullable: true })
  pinSource!: string | null;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;

  @UpdateDateColumn()
  updatedAt!: Generated<Timestamp>;

  @UpdateIdColumn()
  updateId!: Generated<string>;
}
