import { CreateDateColumn, ForeignKeyColumn, Index, Table, type Generated, type Timestamp } from '@immich/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { PlaceProfileTable } from 'src/schema/tables/place-profile.table.js';

// "Not this place" feedback: assets the user dismissed from a profile's
// search results. Hard-excluded from all later searches of that profile
// (exemplars deliberately re-add, which clears the dismissal).
@Index({ columns: ['assetId'] })
@Table('place_profile_dismissal')
export class PlaceProfileDismissalTable {
  @ForeignKeyColumn(() => PlaceProfileTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', primary: true })
  placeProfileId!: string;

  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', primary: true })
  assetId!: string;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}
