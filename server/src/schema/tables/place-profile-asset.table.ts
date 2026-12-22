import { CreateDateColumn, ForeignKeyColumn, Index, Table, type Generated, type Timestamp } from '@immich/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { PlaceProfileTable } from 'src/schema/tables/place-profile.table.js';

// Exemplar photos of a place profile. Exemplars stay ordinary assets; deleting
// either side removes the membership row.
@Index({ columns: ['assetId'] })
@Table('place_profile_asset')
export class PlaceProfileAssetTable {
  @ForeignKeyColumn(() => PlaceProfileTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', primary: true })
  placeProfileId!: string;

  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', primary: true })
  assetId!: string;

  @CreateDateColumn()
  addedAt!: Generated<Timestamp>;
}
