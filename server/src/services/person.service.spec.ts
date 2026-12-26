import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { AssetEditAction, MirrorAxis } from 'src/dtos/editing.dto.js';
import { PeopleUsersUpsertType, PersonUserRole, mapFaces, mapPerson } from 'src/dtos/person.dto.js';
import {
  AssetFileType,
  CacheControl,
  JobName,
  JobStatus,
  SharingDirection,
  SourceType,
  SystemMetadataKey,
} from 'src/enum.js';
import { Resource } from 'src/resource-paths.js';
import { PersonService } from 'src/services/person.service.js';
import { ImmichFileResponse } from 'src/utils/file.js';
import { AssetFaceFactory } from 'test/factories/asset-face.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { PartnerFactory } from 'test/factories/partner.factory.js';
import { PersonGroupFactory } from 'test/factories/person-group.factory.js';
import { PersonFactory } from 'test/factories/person.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { systemConfigStub } from 'test/fixtures/system-config.stub.js';
import {
  getAsDetectedFace,
  getDehydrated,
  getForAsset,
  getForAssetFace,
  getForDetectedFaces,
  getForFaceSearch,
  getForFacialRecognitionJob,
  getForPartner,
} from 'test/mappers.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';
import { ServiceMocks, expectResourceEvents, makeStream, newTestService } from 'test/utils.js';

const PERSON_READ_ROLES = [PersonUserRole.Read, PersonUserRole.Write, PersonUserRole.Admin];
const PERSON_WRITE_ROLES = [PersonUserRole.Write, PersonUserRole.Admin];

const storedFace = (id: string, x1: number) => ({
  originalPath: '/photos/a.jpg',
  id,
  imageWidth: 4000,
  imageHeight: 3000,
  boundingBoxX1: x1,
  boundingBoxY1: 100,
  boundingBoxX2: x1 + 100,
  boundingBoxY2: 200,
});

const assetWithPreview = (exifImageWidth: number) =>
  AssetFactory.from()
    .file({ type: AssetFileType.Preview })
    .exif({ exifImageWidth, exifImageHeight: (exifImageWidth * 3) / 4 })
    .build();

const newPersonUser = (role = PersonUserRole.Read, user = UserFactory.create()) => ({ ...user, role });

const newPersonShare = (dto: { personId: string; sharedById: string; sharedWithId: string }) => ({
  ...dto,
  role: PersonUserRole.Read,
  sharedBy: getDehydrated(UserFactory.create({ id: dto.sharedById })),
  sharedWith: getDehydrated(UserFactory.create({ id: dto.sharedWithId })),
});

describe(PersonService.name, () => {
  let sut: PersonService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(PersonService));
  });

  it('should be defined', () => {
    expect(sut).toBeDefined();
  });

  describe('getAll', () => {
    it('should get all hidden and visible people with thumbnails', async () => {
      const auth = AuthFactory.create();
      const [person, hiddenPerson] = [PersonFactory.create(), PersonFactory.create({ isHidden: true })];

      mocks.person.getAllForUser.mockResolvedValue({
        items: [getDehydrated({ ...person, faceCount: 3 }), getDehydrated({ ...hiddenPerson, faceCount: 3 })],
        hasNextPage: false,
        total: 2,
        hidden: 1,
      });
      mocks.partner.getAll.mockResolvedValue([]);
      await expect(sut.getAll(auth, { withHidden: true, page: 1, size: 10 })).resolves.toEqual({
        hasNextPage: false,
        total: 2,
        hidden: 1,
        people: [
          expect.objectContaining({ id: person.personGroupId, isHidden: false }),
          expect.objectContaining({
            id: hiddenPerson.personGroupId,
            isHidden: true,
          }),
        ],
      });
      expect(mocks.person.getAllForUser).toHaveBeenCalledWith({ skip: 0, take: 10 }, auth.user.id, {
        withHidden: true,
        partnerIds: [],
      });
    });

    it('should get all visible people and favorites should be first in the array', async () => {
      const auth = AuthFactory.create();
      const [isFavorite, person] = [PersonFactory.create({ isFavorite: true }), PersonFactory.create()];

      mocks.person.getAllForUser.mockResolvedValue({
        items: [getDehydrated({ ...isFavorite, faceCount: 3 }), getDehydrated({ ...person, faceCount: 3 })],
        hasNextPage: false,
        total: 2,
        hidden: 1,
      });
      mocks.partner.getAll.mockResolvedValue([]);
      await expect(sut.getAll(auth, { withHidden: false, page: 1, size: 10 })).resolves.toEqual({
        hasNextPage: false,
        total: 2,
        hidden: 1,
        people: [
          expect.objectContaining({
            id: isFavorite.personGroupId,
            isFavorite: true,
          }),
          expect.objectContaining({ id: person.personGroupId, isFavorite: false }),
        ],
      });
      expect(mocks.person.getAllForUser).toHaveBeenCalledWith({ skip: 0, take: 10 }, auth.user.id, {
        withHidden: false,
        partnerIds: [],
      });
    });

    it('should pass the closest person to the query', async () => {
      const auth = AuthFactory.create();
      const closestPersonId = newUuid();

      mocks.person.getAllForUser.mockResolvedValue({ items: [], hasNextPage: false, total: 0, hidden: 0 });
      mocks.partner.getAll.mockResolvedValue([]);
      await expect(sut.getAll(auth, { closestPersonId, page: 1, size: 10 })).resolves.toEqual({
        people: [],
        hasNextPage: false,
        total: 0,
        hidden: 0,
      });
      expect(mocks.person.getAllForUser).toHaveBeenCalledWith({ skip: 0, take: 10 }, auth.user.id, {
        withHidden: false,
        partnerIds: [],
        closestPersonId,
      });
    });
  });

  describe('getById', () => {
    it('should require person.read permission', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();
      mocks.person.getByGroupId.mockResolvedValue(person);
      await expect(sut.getById(auth, person.personGroupId)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
        PERSON_READ_ROLES,
      );
    });

    it('should throw a bad request when person is not found', async () => {
      const auth = AuthFactory.create();
      const ids = [{ personGroupId: 'unknown', ownerId: auth.user.id }];

      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));
      await expect(sut.getById(auth, 'unknown')).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_READ_ROLES);
    });

    it('should get a person by id', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));
      mocks.person.getByGroupId.mockResolvedValue(person);
      await expect(sut.getById(auth, person.personGroupId)).resolves.toEqual(
        expect.objectContaining({ id: person.personGroupId }),
      );
      expect(mocks.person.getByGroupId).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        personGroupId: person.personGroupId,
      });
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_READ_ROLES);
    });
  });

  describe('getThumbnail', () => {
    it('should require person.read permission', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getForThumbnail.mockResolvedValue({
        thumbnailPath: person.thumbnailPath,
        sharedThumbnailPath: null,
      });
      await expect(sut.getThumbnail(auth, person.personGroupId)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.storage.createReadStream).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
        PERSON_READ_ROLES,
      );
    });

    it('should throw an error when personId is invalid', async () => {
      const auth = AuthFactory.create();
      const ids = [{ personGroupId: 'unknown', ownerId: auth.user.id }];

      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));
      mocks.person.getForThumbnail.mockResolvedValue(undefined);
      await expect(sut.getThumbnail(auth, 'unknown')).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.storage.createReadStream).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_READ_ROLES);
    });

    it('should throw an error when person has no thumbnail', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ thumbnailPath: '' });
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.person.getForThumbnail.mockResolvedValue({ thumbnailPath: '', sharedThumbnailPath: null });
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));
      await expect(sut.getThumbnail(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.storage.createReadStream).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_READ_ROLES);
    });

    it('should serve the thumbnail', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.person.getForThumbnail.mockResolvedValue({
        thumbnailPath: person.thumbnailPath,
        sharedThumbnailPath: null,
      });
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));
      await expect(sut.getThumbnail(auth, person.personGroupId)).resolves.toEqual(
        new ImmichFileResponse({
          path: person.thumbnailPath,
          contentType: 'image/jpeg',
          cacheControl: CacheControl.PrivateWithoutCache,
        }),
      );
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_READ_ROLES);
    });

    it('should fall back to a shared thumbnail', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.person.getForThumbnail.mockResolvedValue({
        thumbnailPath: '',
        sharedThumbnailPath: person.thumbnailPath,
      });
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));
      await expect(sut.getThumbnail(auth, person.personGroupId)).resolves.toEqual(
        new ImmichFileResponse({
          path: person.thumbnailPath,
          contentType: 'image/jpeg',
          cacheControl: CacheControl.PrivateWithoutCache,
        }),
      );
    });
  });

  describe('update', () => {
    it('should require person.write permission', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id });

      await expect(sut.update(auth, person.personGroupId, { isHidden: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
        PERSON_WRITE_ROLES,
      );
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should throw an error when personId is invalid', async () => {
      const auth = AuthFactory.create();

      mocks.access.person.checkAccess.mockResolvedValue(new Set());
      await expect(sut.update(auth, 'person-1', { name: 'Person 1' })).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set([{ personGroupId: 'person-1', ownerId: auth.user.id }]),
        PERSON_WRITE_ROLES,
      );
      expect(mocks.person.updateForWritableOwners).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should throw an error when personal properties are updated for another user', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      await expect(
        sut.update(auth, person.personGroupId, { userId: person.ownerId, name: 'Person 1', isFavorite: true }),
      ).rejects.toThrow('Only name and birthDate can be updated for other users');
      expect(mocks.access.person.checkAccess).not.toHaveBeenCalled();
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.person.updateForWritableOwners).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it("should update a person's name for every user with write access", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, name: 'Person 1' });
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));
      mocks.person.update.mockResolvedValue(person);

      await expect(sut.update(auth, person.personGroupId, { name: 'Person 1' })).resolves.toEqual(
        expect.objectContaining({ id: person.personGroupId, name: 'Person 1' }),
      );

      expect(mocks.person.updateForWritableOwners).toHaveBeenCalledWith(
        { userId: auth.user.id, personGroupId: person.personGroupId },
        {
          name: 'Person 1',
        },
      );
      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        personGroupId: person.personGroupId,
        name: 'Person 1',
      });
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_WRITE_ROLES);
    });

    it("should update another user's person when userId is provided", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ name: 'Person 1' });
      const ids = [{ personGroupId: person.personGroupId, ownerId: person.ownerId }];

      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));

      await expect(
        sut.update(auth, person.personGroupId, { name: 'Person 1', userId: person.ownerId }),
      ).resolves.toEqual(expect.objectContaining({ id: person.personGroupId, name: 'Person 1' }));

      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        name: 'Person 1',
      });
      expect(mocks.person.updateForWritableOwners).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_WRITE_ROLES);
    });

    it("should only update the user's own person when userId is the current user", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, name: 'Person 1' });
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));

      await expect(
        sut.update(auth, person.personGroupId, { name: 'Person 1', isFavorite: true, userId: auth.user.id }),
      ).resolves.toEqual(expect.objectContaining({ id: person.personGroupId, name: 'Person 1' }));

      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        personGroupId: person.personGroupId,
        name: 'Person 1',
        isFavorite: true,
      });
      expect(mocks.person.updateForWritableOwners).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_WRITE_ROLES);
    });

    it("should update a person's date of birth for every user with write access", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, birthDate: new Date('1976-06-30') });

      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.person.update.mockResolvedValue(person);

      await expect(sut.update(auth, person.personGroupId, { birthDate: '1976-06-30' })).resolves.toEqual({
        id: person.personGroupId,
        name: person.name,
        birthDate: '1976-06-30',
        thumbnailPath: person.thumbnailPath,
        isHidden: false,
        isFavorite: false,
        otherPeople: [],
        sharedBy: [],
        sharedWith: [],
        updatedAt: expect.any(String),
      });
      expect(mocks.person.updateForWritableOwners).toHaveBeenCalledWith(
        { userId: auth.user.id, personGroupId: person.personGroupId },
        {
          birthDate: '1976-06-30',
        },
      );
      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        personGroupId: person.personGroupId,
        birthDate: '1976-06-30',
      });
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('should update a person visibility', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, isHidden: true });
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));

      await expect(sut.update(auth, person.personGroupId, { isHidden: true })).resolves.toEqual(
        expect.objectContaining({ isHidden: true }),
      );

      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        isHidden: true,
      });
      expect(mocks.person.updateForWritableOwners).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_WRITE_ROLES);
    });

    it('should update a person favorite status', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, isFavorite: true });
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));

      await expect(sut.update(auth, person.personGroupId, { isFavorite: true })).resolves.toEqual(
        expect.objectContaining({ isFavorite: true }),
      );

      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        isFavorite: true,
      });
      expect(mocks.person.updateForWritableOwners).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_WRITE_ROLES);
    });

    it('should update shared and personal properties together', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, name: 'Person 1', isFavorite: true });

      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.person.update.mockResolvedValue(person);

      await expect(sut.update(auth, person.personGroupId, { name: 'Person 1', isFavorite: true })).resolves.toEqual(
        expect.objectContaining({ name: 'Person 1', isFavorite: true }),
      );

      expect(mocks.person.updateForWritableOwners).toHaveBeenCalledWith(
        { userId: auth.user.id, personGroupId: person.personGroupId },
        {
          name: 'Person 1',
        },
      );
      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        personGroupId: person.personGroupId,
        name: 'Person 1',
        isFavorite: true,
      });
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
        PERSON_WRITE_ROLES,
      );
    });

    it("should update a person's thumbnailPath", async () => {
      const face = AssetFaceFactory.create();
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id });
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.person.update.mockResolvedValue(person);
      mocks.person.getForFeatureFaceUpdate.mockResolvedValue(face);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([face.assetId]));
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));

      await expect(sut.update(auth, person.personGroupId, { featureFaceAssetId: face.assetId })).resolves.toEqual(
        expect.objectContaining({ id: person.personGroupId }),
      );

      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        faceAssetId: face.id,
      });
      expect(mocks.person.getForFeatureFaceUpdate).toHaveBeenCalledWith({
        assetId: face.assetId,
        personGroupId: person.personGroupId,
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.PersonGenerateThumbnail,
        data: { ownerId: person.ownerId, personGroupId: person.personGroupId },
      });
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_WRITE_ROLES);
    });

    it('should throw an error when the face feature assetId is invalid', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id });

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['-1']));
      mocks.person.getForFeatureFaceUpdate.mockResolvedValue(undefined);

      await expect(sut.update(auth, person.personGroupId, { featureFaceAssetId: '-1' })).rejects.toThrow(
        BadRequestException,
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.person.updateForWritableOwners).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should only tell the owner about personal changes', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, isHidden: true, sharedWith: [newPersonUser()] });
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.person.update.mockResolvedValue(person);

      await sut.update(auth, person.personGroupId, { isHidden: true });

      expectResourceEvents(mocks, {
        userIds: [auth.user.id],
        changed: [Resource.person({ id: person.personGroupId }), Resource.searchPerson()],
      });
    });

    it('should tell the sharees and the writable owners about a new name', async () => {
      const auth = AuthFactory.create();
      const [sharee, writer, reader, writerSharee] = [
        newPersonUser(),
        newPersonUser(PersonUserRole.Write),
        newPersonUser(PersonUserRole.Read),
        UserFactory.create(),
      ];
      const person = PersonFactory.create({ ownerId: auth.user.id, sharedWith: [sharee], sharedBy: [writer, reader] });
      const { personGroupId } = person;
      mocks.access.person.checkAccess.mockResolvedValue(new Set([{ personGroupId, ownerId: auth.user.id }]));
      mocks.person.updateForWritableOwners.mockResolvedValue();
      mocks.person.update.mockResolvedValue(person);
      mocks.personUser.searchPeopleUsers.mockResolvedValue([
        newPersonShare({ personId: personGroupId, sharedById: writer.id, sharedWithId: writerSharee.id }),
      ]);

      await sut.update(auth, personGroupId, { name: 'Person 1' });

      expect(mocks.personUser.searchPeopleUsers).toHaveBeenCalledWith(writer.id, {
        personId: personGroupId,
        direction: SharingDirection.SharedBy,
      });
      expectResourceEvents(mocks, {
        userIds: [auth.user.id, sharee.id, writer.id, writerSharee.id],
        changed: [Resource.person({ id: personGroupId }), Resource.searchPerson()],
      });
    });

    it("should tell the owner and their sharees about a change to another user's person", async () => {
      const auth = AuthFactory.create();
      const sharee = newPersonUser();
      const person = PersonFactory.create({
        sharedWith: [newPersonUser(PersonUserRole.Write, UserFactory.create({ id: auth.user.id })), sharee],
      });
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: person.ownerId }]),
      );
      mocks.person.update.mockResolvedValue(person);

      await sut.update(auth, person.personGroupId, { name: 'Person 1', userId: person.ownerId });

      expectResourceEvents(mocks, {
        userIds: [person.ownerId, auth.user.id, sharee.id],
        changed: [Resource.person({ id: person.personGroupId }), Resource.searchPerson()],
      });
    });
  });

  describe('updateAll', () => {
    it('should throw an error when personId is invalid', async () => {
      mocks.access.person.checkAccess.mockResolvedValue(new Set());

      await expect(sut.updateAll(authStub.admin, { people: [{ id: 'person-1', name: 'Person 1' }] })).resolves.toEqual([
        { error: BulkIdErrorReason.UNKNOWN, id: 'person-1', success: false },
      ]);
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.person.updateForWritableOwners).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(
        authStub.admin.user.id,
        new Set([{ personGroupId: 'person-1', ownerId: authStub.admin.user.id }]),
        PERSON_WRITE_ROLES,
      );
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell everyone once about all updated people', async () => {
      const auth = AuthFactory.create();
      const sharee = newPersonUser();
      const [person1, person2] = [
        PersonFactory.create({ ownerId: auth.user.id, sharedWith: [sharee] }),
        PersonFactory.create({ ownerId: auth.user.id }),
      ];
      for (const { personGroupId } of [person1, person2]) {
        mocks.access.person.checkAccess.mockResolvedValueOnce(new Set([{ personGroupId, ownerId: auth.user.id }]));
      }
      mocks.person.updateForWritableOwners.mockResolvedValue();
      mocks.person.update.mockResolvedValueOnce(person1).mockResolvedValueOnce(person2);

      await sut.updateAll(auth, {
        people: [
          { id: person1.personGroupId, name: 'Person 1' },
          { id: person2.personGroupId, isHidden: true },
        ],
      });

      expectResourceEvents(mocks, {
        userIds: [auth.user.id, sharee.id],
        changed: [Resource.people(), Resource.searchPerson()],
      });
    });
  });

  describe('delete', () => {
    it('should not tell anyone without delete access', async () => {
      await expect(sut.delete(AuthFactory.create(), newUuid(), {})).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.person.delete).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell the owner and the users it was shared with', async () => {
      const auth = AuthFactory.create();
      const [sharee, otherSharee] = [UserFactory.create(), UserFactory.create()];
      const person = PersonFactory.create({ ownerId: auth.user.id });
      const { personGroupId } = person;
      mocks.access.person.checkAccess.mockResolvedValue(new Set([{ personGroupId, ownerId: auth.user.id }]));
      mocks.personUser.searchPeopleUsers.mockResolvedValue([
        newPersonShare({ personId: personGroupId, sharedById: auth.user.id, sharedWithId: sharee.id }),
        newPersonShare({ personId: newUuid(), sharedById: auth.user.id, sharedWithId: otherSharee.id }),
      ]);
      mocks.person.delete.mockResolvedValue([person]);

      await sut.delete(auth, personGroupId, {});

      expect(mocks.personUser.searchPeopleUsers).toHaveBeenCalledWith(auth.user.id, {
        direction: SharingDirection.SharedBy,
      });
      expectResourceEvents(mocks, {
        userIds: [auth.user.id, sharee.id],
        changed: [Resource.searchPerson()],
        deleted: [Resource.person({ id: personGroupId })],
      });
    });
  });

  describe('deleteAll', () => {
    it('should tell the owner once about all deleted people', async () => {
      const auth = AuthFactory.create();
      const people = [PersonFactory.create({ ownerId: auth.user.id }), PersonFactory.create({ ownerId: auth.user.id })];
      const ids = people.map(({ personGroupId }) => personGroupId);
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set(ids.map((personGroupId) => ({ personGroupId, ownerId: auth.user.id }))),
      );
      mocks.personUser.searchPeopleUsers.mockResolvedValue([]);
      mocks.person.delete.mockResolvedValue(people);

      await sut.deleteAll(auth, { ids });

      expectResourceEvents(mocks, {
        userIds: [auth.user.id],
        changed: [Resource.searchPerson()],
        deleted: ids.map((id) => Resource.person({ id })),
      });
    });
  });

  describe('mergePeople', () => {
    it('should not tell anyone when merging fewer than two people', async () => {
      await expect(sut.mergePeople(AuthFactory.create(), { ids: [newUuid()] })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should not tell anyone when no person can be merged', async () => {
      const ids = [newUuid(), newUuid()];
      mocks.access.person.checkAccess.mockResolvedValue(new Set());

      await sut.mergePeople(AuthFactory.create(), { ids });

      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell every owner of the merged people', async () => {
      const auth = AuthFactory.create();
      const other = UserFactory.create();
      const target = PersonFactory.create({ ownerId: auth.user.id });
      const source = PersonFactory.create({ ownerId: auth.user.id });
      const otherSource = PersonFactory.create({ ownerId: other.id, personGroupId: source.personGroupId });
      const ids = [target.personGroupId, source.personGroupId];
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set(ids.map((personGroupId) => ({ personGroupId, ownerId: auth.user.id }))),
      );
      mocks.person.getForMergePerson.mockResolvedValue([target, source, otherSource]);
      mocks.person.updateGroupId.mockResolvedValue({ ...otherSource, personGroupId: target.personGroupId });
      mocks.person.reassignFaces.mockResolvedValue(1);
      mocks.person.delete.mockResolvedValue([source]);

      await sut.mergePeople(auth, { ids });

      expectResourceEvents(
        mocks,
        { userIds: [auth.user.id, other.id], changed: [Resource.people(), Resource.searchPerson()] },
        { userIds: [auth.user.id], changed: [Resource.faces()] },
        { userIds: [auth.user.id], deleted: [Resource.person({ id: source.personGroupId })] },
        { userIds: [other.id], deleted: [Resource.person({ id: source.personGroupId })] },
      );
    });

    it('should not tell an owner whose person was skipped', async () => {
      const auth = AuthFactory.create();
      const other = UserFactory.create();
      const target = PersonFactory.create({ ownerId: auth.user.id });
      const source = PersonFactory.create({ ownerId: auth.user.id });
      const otherTarget = PersonFactory.create({
        ownerId: other.id,
        personGroupId: target.personGroupId,
        name: 'Target',
      });
      const otherSource = PersonFactory.create({
        ownerId: other.id,
        personGroupId: source.personGroupId,
        name: 'Source',
      });
      const ids = [target.personGroupId, source.personGroupId];
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set(ids.map((personGroupId) => ({ personGroupId, ownerId: auth.user.id }))),
      );
      mocks.person.getForMergePerson.mockResolvedValue([target, source, otherTarget, otherSource]);
      mocks.person.reassignFaces.mockResolvedValue(1);
      mocks.person.delete.mockResolvedValue([source]);

      await sut.mergePeople(auth, { ids });

      expectResourceEvents(
        mocks,
        { userIds: [auth.user.id, other.id], changed: [Resource.people(), Resource.searchPerson()] },
        { userIds: [auth.user.id], changed: [Resource.faces()] },
        { userIds: [auth.user.id], deleted: [Resource.person({ id: source.personGroupId })] },
      );
    });
  });

  describe('reassignFaces', () => {
    it('should throw an error if user has no access to the person', async () => {
      mocks.access.person.checkAccess.mockResolvedValue(new Set());

      await expect(
        sut.reassignFaces(AuthFactory.create(), 'person-id', {
          data: [{ personId: 'asset-face-1', assetId: '' }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.job.queue).not.toHaveBeenCalledWith();
      expect(mocks.job.queueAll).not.toHaveBeenCalledWith();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell the owners of both people', async () => {
      const auth = AuthFactory.create();
      const other = UserFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, faceAssetId: newUuid() });
      const source = PersonFactory.create({ ownerId: other.id });
      const face = AssetFaceFactory.create({ personGroupId: source.personGroupId });
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([person, source].map(({ personGroupId }) => ({ personGroupId, ownerId: auth.user.id }))),
      );
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getFacesByIds.mockResolvedValue([getForAssetFace(face)]);
      mocks.person.reassignFace.mockResolvedValue(1);
      mocks.person.getForMergePerson.mockResolvedValue([person, source]);

      await sut.reassignFaces(auth, person.personGroupId, {
        data: [{ personId: source.personGroupId, assetId: face.assetId }],
      });

      expect(mocks.person.getForMergePerson).toHaveBeenCalledWith([person.personGroupId, source.personGroupId]);
      expectResourceEvents(
        mocks,
        { userIds: [auth.user.id, other.id], changed: [Resource.people()] },
        { userIds: [auth.user.id], changed: [Resource.faces()] },
      );
    });

    it('should reassign a face', async () => {
      const face = AssetFaceFactory.create();
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFacesByIds.mockResolvedValue([getForAssetFace(face)]);
      mocks.person.reassignFace.mockResolvedValue(1);
      mocks.person.getRandomFace.mockResolvedValue(AssetFaceFactory.create());
      mocks.person.refreshFaces.mockResolvedValue();
      mocks.person.reassignFace.mockResolvedValue(5);
      mocks.person.update.mockResolvedValue(person);
      mocks.person.getForMergePerson.mockResolvedValue([person]);

      await expect(
        sut.reassignFaces(auth, person.personGroupId, {
          data: [{ personId: person.personGroupId, assetId: face.assetId }],
        }),
      ).resolves.toBeDefined();

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: person.ownerId, personGroupId: person.personGroupId },
        },
      ]);
    });
  });

  describe('handlePersonMigration', () => {
    it('should not move person files', async () => {
      await expect(sut.handlePersonMigration(PersonFactory.create())).resolves.toBe(JobStatus.Failed);
    });
  });

  describe('getFacesById', () => {
    it('should get the bounding boxes for an asset', async () => {
      const auth = AuthFactory.create();
      const face = AssetFaceFactory.create();
      const asset = AssetFactory.from({ id: face.assetId }).exif().build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.person.getFaces.mockResolvedValue([getForAssetFace(face)]);
      mocks.asset.getForFaces.mockResolvedValue({ edits: [], ...asset.exifInfo });
      await expect(sut.getFacesById(auth, { id: face.assetId })).resolves.toStrictEqual([
        mapFaces(getForAssetFace(face)),
      ]);
    });

    it('should reject if the user has not access to the asset', async () => {
      const face = AssetFaceFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.person.getFaces.mockResolvedValue([getForAssetFace(face)]);
      await expect(sut.getFacesById(AuthFactory.create(), { id: face.assetId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('createFace', () => {
    it('should create a manual face and initialize the person feature photo creation', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.create();
      const person = PersonFactory.create({ faceAssetId: null });
      const featureFace = AssetFaceFactory.create({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        sourceType: SourceType.Manual,
      });

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getRandomFace.mockResolvedValue(featureFace);
      mocks.person.update.mockResolvedValue({ ...person, faceAssetId: featureFace.id });
      mocks.person.getForMergePerson.mockResolvedValue([person]);

      await expect(
        sut.createFace(auth, {
          assetId: asset.id,
          personId: person.personGroupId,
          imageHeight: 500,
          imageWidth: 400,
          x: 10,
          y: 20,
          width: 100,
          height: 110,
        }),
      ).resolves.toBeUndefined();

      expect(mocks.asset.getById).toHaveBeenCalledWith(asset.id, { edits: true, exifInfo: true });
      expect(mocks.person.createAssetFace).toHaveBeenCalledWith({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        imageHeight: 500,
        imageWidth: 400,
        boundingBoxX1: 10,
        boundingBoxX2: 110,
        boundingBoxY1: 20,
        boundingBoxY2: 130,
        sourceType: SourceType.Manual,
      });
      expect(mocks.person.getRandomFace).toHaveBeenCalledWith(person.personGroupId);
      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        faceAssetId: featureFace.id,
      });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: person.ownerId, personGroupId: person.personGroupId },
        },
      ]);
    });

    it('should not update the person feature photo if one already exists', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.create();
      const person = PersonFactory.create({ faceAssetId: newUuid() });

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getForMergePerson.mockResolvedValue([person]);

      await expect(
        sut.createFace(auth, {
          assetId: asset.id,
          personId: person.personGroupId,
          imageHeight: 500,
          imageWidth: 400,
          x: 10,
          y: 20,
          width: 100,
          height: 110,
        }),
      ).resolves.toBeUndefined();

      expect(mocks.person.createAssetFace).toHaveBeenCalledOnce();
      expect(mocks.person.getRandomFace).not.toHaveBeenCalled();
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('should reject creating a face on an asset the user does not own', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.create();
      const person = PersonFactory.create({ faceAssetId: null });

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );

      await expect(
        sut.createFace(auth, {
          assetId: asset.id,
          personId: person.personGroupId,
          imageHeight: 500,
          imageWidth: 400,
          x: 10,
          y: 20,
          width: 100,
          height: 110,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.person.createAssetFace).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell every owner of the person', async () => {
      const auth = AuthFactory.create();
      const other = UserFactory.create();
      const asset = AssetFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, faceAssetId: newUuid() });
      const otherPerson = PersonFactory.create({ ownerId: other.id, personGroupId: person.personGroupId });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getForMergePerson.mockResolvedValue([person, otherPerson]);

      await sut.createFace(auth, {
        assetId: asset.id,
        personId: person.personGroupId,
        imageHeight: 500,
        imageWidth: 400,
        x: 10,
        y: 20,
        width: 100,
        height: 110,
      });

      expectResourceEvents(
        mocks,
        { userIds: [auth.user.id, other.id], changed: [Resource.person({ id: person.personGroupId })] },
        { userIds: [auth.user.id], changed: [Resource.faces()] },
      );
    });
  });

  describe('deleteFace', () => {
    it('should not tell anyone without delete access', async () => {
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.deleteFace(AuthFactory.create(), newUuid(), { force: false })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.person.softDeleteAssetFaces).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell every owner of the person', async () => {
      const auth = AuthFactory.create();
      const other = UserFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id });
      const otherPerson = PersonFactory.create({ ownerId: other.id, personGroupId: person.personGroupId });
      const face = AssetFaceFactory.create({ personGroupId: person.personGroupId });
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, null));
      mocks.person.getForMergePerson.mockResolvedValue([person, otherPerson]);

      await sut.deleteFace(auth, face.id, { force: false });

      expectResourceEvents(
        mocks,
        { userIds: [auth.user.id, other.id], changed: [Resource.person({ id: person.personGroupId })] },
        { userIds: [auth.user.id], changed: [Resource.faces()] },
      );
    });

    it('should only tell the asset owner about a face without a person', async () => {
      const auth = AuthFactory.create();
      const face = AssetFaceFactory.create({ personGroupId: null });
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, null));

      await sut.deleteFace(auth, face.id, { force: true });

      expect(mocks.person.getForMergePerson).not.toHaveBeenCalled();
      expectResourceEvents(mocks, { userIds: [auth.user.id], changed: [Resource.faces()] });
    });

    it('should not tell anyone when the face was already deleted', async () => {
      const face = AssetFaceFactory.create();
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(undefined);

      await sut.deleteFace(AuthFactory.create(), face.id, { force: true });

      expect(mocks.person.deleteAssetFace).toHaveBeenCalledWith(face.id);
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });
  });

  describe('createNewFeaturePhoto', () => {
    it('should change person feature photo', async () => {
      const person = PersonFactory.create();

      mocks.person.getRandomFace.mockResolvedValue(AssetFaceFactory.create());
      await sut.createNewFeaturePhoto([person]);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: person.ownerId, personGroupId: person.personGroupId },
        },
      ]);
    });
  });

  describe('reassignFacesById', () => {
    it('should create a new person', async () => {
      const auth = AuthFactory.create();
      const face = AssetFaceFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, faceAssetId: newUuid() });

      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFaceById.mockResolvedValue(getForAssetFace(face));
      mocks.person.reassignFace.mockResolvedValue(1);
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getForMergePerson.mockResolvedValue([person]);
      await expect(sut.reassignFacesById(auth, person.personGroupId, { id: face.id })).resolves.toEqual({
        birthDate: person.birthDate,
        isHidden: person.isHidden,
        isFavorite: person.isFavorite,
        id: person.personGroupId,
        name: person.name,
        otherPeople: [],
        sharedBy: [],
        sharedWith: [],
        thumbnailPath: person.thumbnailPath,
        updatedAt: expect.any(String),
      });

      expect(mocks.job.queue).not.toHaveBeenCalledWith();
      expect(mocks.job.queueAll).not.toHaveBeenCalledWith();
    });

    it('should fail if user has not the correct permissions on the asset', async () => {
      const auth = AuthFactory.create();
      const face = AssetFaceFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id });

      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set());
      mocks.person.getFaceById.mockResolvedValue(getForAssetFace(face));
      mocks.person.reassignFace.mockResolvedValue(1);
      mocks.person.getByGroupId.mockResolvedValue(person);
      await expect(
        sut.reassignFacesById(auth, person.personGroupId, {
          id: face.id,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.job.queue).not.toHaveBeenCalledWith();
      expect(mocks.job.queueAll).not.toHaveBeenCalledWith();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell the owners of both people', async () => {
      const auth = AuthFactory.create();
      const other = UserFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, faceAssetId: newUuid() });
      const source = PersonFactory.create({ ownerId: other.id });
      const face = AssetFaceFactory.create({ personGroupId: source.personGroupId });
      mocks.access.person.checkAccess.mockResolvedValue(
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
      );
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFaceById.mockResolvedValue(getForAssetFace(face));
      mocks.person.reassignFace.mockResolvedValue(1);
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getForMergePerson.mockResolvedValue([person, source]);

      await sut.reassignFacesById(auth, person.personGroupId, { id: face.id });

      expectResourceEvents(
        mocks,
        {
          userIds: [auth.user.id, other.id],
          changed: [Resource.person({ id: person.personGroupId }), Resource.person({ id: source.personGroupId })],
        },
        { userIds: [auth.user.id], changed: [Resource.faces()] },
      );
    });
  });

  describe('createPerson', () => {
    it('should create a new person in a new group', async () => {
      const auth = AuthFactory.create();
      const group = PersonGroupFactory.create();

      mocks.person.createGroup.mockResolvedValue(group);
      mocks.person.create.mockResolvedValue(PersonFactory.create({ personGroupId: group.id }));
      await expect(sut.create(auth, {})).resolves.toBeDefined();

      expect(mocks.person.createGroup).toHaveBeenCalledWith(auth.user.id);
      expect(mocks.person.create).toHaveBeenCalledWith({ ownerId: auth.user.id, personGroupId: group.id });
    });

    it('should tell the owner about the new person', async () => {
      const auth = AuthFactory.create();
      const group = PersonGroupFactory.create();
      mocks.person.createGroup.mockResolvedValue(group);
      mocks.person.create.mockResolvedValue(PersonFactory.create({ ownerId: auth.user.id, personGroupId: group.id }));

      await sut.create(auth, {});

      expectResourceEvents(mocks, { userIds: [auth.user.id], changed: [Resource.people(), Resource.searchPerson()] });
    });
  });

  describe('handlePersonCleanup', () => {
    it('should delete people without faces', async () => {
      const person = PersonFactory.create();

      mocks.person.getAllWithoutFaces.mockResolvedValue([person]);
      mocks.person.delete.mockResolvedValue([person]);

      await sut.handlePersonCleanup();

      expect(mocks.person.delete).toHaveBeenCalledWith([person.personGroupId], undefined);
      expect(mocks.person.deleteEmptyGroups).toHaveBeenCalledWith();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(person.thumbnailPath);
    });
  });

  describe('handleQueueDetectFaces', () => {
    it('should skip if machine learning is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(sut.handleQueueDetectFaces({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.get).toHaveBeenCalled();
    });

    it('should queue missing assets', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.streamForDetectFacesJob.mockReturnValue(makeStream([asset]));

      await sut.handleQueueDetectFaces({ force: false });

      expect(mocks.assetJob.streamForDetectFacesJob).toHaveBeenCalledWith(false);
      expect(mocks.database.vacuum).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.AssetDetectFaces,
          data: { id: asset.id },
        },
      ]);
    });

    it('should queue all assets', async () => {
      const asset = AssetFactory.create();
      const person = PersonFactory.create();

      mocks.assetJob.streamForDetectFacesJob.mockReturnValue(makeStream([asset]));
      mocks.person.getAllWithoutFaces.mockResolvedValue([person]);
      mocks.person.delete.mockResolvedValue([person]);

      await sut.handleQueueDetectFaces({ force: true });

      expect(mocks.person.deleteFaces).toHaveBeenCalledWith({ sourceType: SourceType.MachineLearning });
      expect(mocks.person.delete).toHaveBeenCalledWith([person.personGroupId], undefined);
      expect(mocks.person.deleteEmptyGroups).toHaveBeenCalledWith();
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'asset_face' });
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'person' });
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'face_search' });
      expect(mocks.storage.unlink).toHaveBeenCalledWith(person.thumbnailPath);
      expect(mocks.assetJob.streamForDetectFacesJob).toHaveBeenCalledWith(true);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.AssetDetectFaces,
          data: { id: asset.id },
        },
      ]);
    });

    it('should refresh all assets', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.streamForDetectFacesJob.mockReturnValue(makeStream([asset]));

      await sut.handleQueueDetectFaces({ force: undefined });

      expect(mocks.person.deleteGroups).not.toHaveBeenCalled();
      expect(mocks.person.deleteFaces).not.toHaveBeenCalled();
      expect(mocks.database.vacuum).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetJob.streamForDetectFacesJob).toHaveBeenCalledWith(undefined);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.AssetDetectFaces,
          data: { id: asset.id },
        },
      ]);
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PersonCleanup });
    });

    it('should delete existing people and faces if forced', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.from().person().build();
      const person = PersonFactory.create();

      mocks.person.getAll.mockReturnValue(makeStream([face.person!, person]));
      mocks.person.getAllFaces.mockReturnValue(makeStream([face]));
      mocks.assetJob.streamForDetectFacesJob.mockReturnValue(makeStream([asset]));
      mocks.person.getAllWithoutFaces.mockResolvedValue([person]);
      mocks.person.delete.mockResolvedValue([person]);
      mocks.person.deleteFaces.mockResolvedValue();

      await sut.handleQueueDetectFaces({ force: true });

      expect(mocks.assetJob.streamForDetectFacesJob).toHaveBeenCalledWith(true);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.AssetDetectFaces,
          data: { id: asset.id },
        },
      ]);
      expect(mocks.person.delete).toHaveBeenCalledWith([person.personGroupId], undefined);
      expect(mocks.person.deleteEmptyGroups).toHaveBeenCalledWith();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(person.thumbnailPath);
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'asset_face' });
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'person' });
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'face_search' });
    });
  });

  describe('handleQueueRecognizeFaces', () => {
    it('should skip if machine learning is disabled', async () => {
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(sut.handleQueueRecognizeFaces({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.get).toHaveBeenCalled();
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('should skip if recognition jobs are already queued', async () => {
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 1,
        completed: 0,
        failed: 0,
        delayed: 0,
      });

      await expect(sut.handleQueueRecognizeFaces({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('should queue missing assets', async () => {
      const face = AssetFaceFactory.create();
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.person.getAllFaces.mockReturnValue(makeStream([face]));
      mocks.person.getAllWithoutFaces.mockResolvedValue([]);

      await sut.handleQueueRecognizeFaces({});

      expect(mocks.person.getAllFaces).toHaveBeenCalledWith({
        personGroupId: null,
        sourceType: SourceType.MachineLearning,
      });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.FacialRecognition,
          data: { id: face.id, deferred: false },
        },
      ]);
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
        lastRun: expect.any(String),
      });
      expect(mocks.database.vacuum).not.toHaveBeenCalled();
    });

    it('should queue all assets', async () => {
      const face = AssetFaceFactory.create();
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.person.getAll.mockReturnValue(makeStream());
      mocks.person.getAllFaces.mockReturnValue(makeStream([face]));
      mocks.person.getAllWithoutFaces.mockResolvedValue([]);

      await sut.handleQueueRecognizeFaces({ force: true });

      expect(mocks.person.getAllFaces).toHaveBeenCalledWith({});
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.FacialRecognition,
          data: { id: face.id, deferred: false },
        },
      ]);
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
        lastRun: expect.any(String),
      });
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'asset_face' });
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'person' });
    });

    it('should run nightly if new face has been added since last run', async () => {
      const face = AssetFaceFactory.create();
      mocks.person.getLatestFaceDate.mockResolvedValue(new Date().toISOString());
      mocks.person.getAllFaces.mockReturnValue(makeStream([face]));
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.person.getAll.mockReturnValue(makeStream());
      mocks.person.getAllFaces.mockReturnValue(makeStream([face]));
      mocks.person.getAllWithoutFaces.mockResolvedValue([]);
      mocks.person.unassignFaces.mockResolvedValue();

      await sut.handleQueueRecognizeFaces({ force: false, nightly: true });

      expect(mocks.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState);
      expect(mocks.person.getLatestFaceDate).toHaveBeenCalledOnce();
      expect(mocks.person.getAllFaces).toHaveBeenCalledWith({
        personGroupId: null,
        sourceType: SourceType.MachineLearning,
      });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.FacialRecognition,
          data: { id: face.id, deferred: false },
        },
      ]);
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
        lastRun: expect.any(String),
        lastWeeklyRun: expect.any(String),
        lastFullRun: expect.any(String),
      });
      expect(mocks.database.vacuum).not.toHaveBeenCalled();
    });

    it('should filter nightly daily tier to faces updated within 7 days', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date(2026, 11, 8, 0, 0, 0); // Tuesday
        vi.setSystemTime(now);
        const state = {
          lastRun: new Date(2026, 11, 7, 0, 0, 0).toISOString(),
          lastWeeklyRun: new Date(2026, 11, 5, 0, 0, 0).toISOString(),
          lastFullRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
        };
        const face = AssetFaceFactory.create();
        mocks.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(key === SystemMetadataKey.FacialRecognitionState ? (state as any) : undefined),
        );
        mocks.person.getLatestFaceDate.mockResolvedValue(new Date(2026, 11, 7, 12, 0, 0).toISOString());
        mocks.person.getAllFaces.mockReturnValue(makeStream([face]));
        mocks.job.getJobCounts.mockResolvedValue({
          active: 1,
          waiting: 0,
          completed: 0,
          failed: 0,
          delayed: 0,
        });

        await sut.handleQueueRecognizeFaces({ force: false, nightly: true });

        expect(mocks.person.getAllFaces).toHaveBeenCalledWith({
          personGroupId: null,
          sourceType: SourceType.MachineLearning,
          updatedAfter: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
        });
        expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
          lastRun: now.toISOString(),
          lastWeeklyRun: state.lastWeeklyRun,
          lastFullRun: state.lastFullRun,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('should run nightly Saturday weekly tier (28d) even if no new photo face was detected since lastRun', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date(2026, 11, 5, 0, 0, 0); // Saturday
        vi.setSystemTime(now);
        const state = {
          lastRun: new Date(2026, 11, 4, 0, 0, 0).toISOString(),
          lastWeeklyRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
          lastFullRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
        };
        const face = AssetFaceFactory.create();
        mocks.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(key === SystemMetadataKey.FacialRecognitionState ? (state as any) : undefined),
        );
        mocks.person.getLatestFaceDate.mockResolvedValue(new Date(2026, 11, 2, 0, 0, 0).toISOString());
        mocks.person.getAllFaces.mockReturnValue(makeStream([face]));
        mocks.job.getJobCounts.mockResolvedValue({
          active: 1,
          waiting: 0,
          completed: 0,
          failed: 0,
          delayed: 0,
        });

        await sut.handleQueueRecognizeFaces({ force: false, nightly: true });

        expect(mocks.person.getAllFaces).toHaveBeenCalledWith({
          personGroupId: null,
          sourceType: SourceType.MachineLearning,
          updatedAfter: new Date(now.getTime() - 28 * 24 * 60 * 60 * 1000),
        });
        expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
          lastRun: now.toISOString(),
          lastWeeklyRun: now.toISOString(),
          lastFullRun: state.lastFullRun,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('should skip nightly if no new face has been added since last run', async () => {
      const lastRun = new Date();

      mocks.systemMetadata.get.mockResolvedValue({ lastRun: lastRun.toISOString() });
      mocks.person.getLatestFaceDate.mockResolvedValue(new Date(lastRun.getTime() - 1).toISOString());
      mocks.person.getAllFaces.mockReturnValue(makeStream([AssetFaceFactory.create()]));
      mocks.person.getAllWithoutFaces.mockResolvedValue([]);

      await sut.handleQueueRecognizeFaces({ force: true, nightly: true });

      expect(mocks.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState);
      expect(mocks.person.getLatestFaceDate).toHaveBeenCalledOnce();
      expect(mocks.person.getAllFaces).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
      expect(mocks.database.vacuum).not.toHaveBeenCalled();
    });

    it('should delete existing people if forced', async () => {
      const face = AssetFaceFactory.from().person().build();
      const person = PersonFactory.create();

      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.person.getAll.mockReturnValue(makeStream([face.person!, person]));
      mocks.person.getAllFaces.mockReturnValue(makeStream([face]));
      mocks.person.getAllWithoutFaces.mockResolvedValue([person]);
      mocks.person.delete.mockResolvedValue([person]);
      mocks.person.unassignFaces.mockResolvedValue();

      await sut.handleQueueRecognizeFaces({ force: true });

      expect(mocks.person.deleteFaces).not.toHaveBeenCalled();
      expect(mocks.person.unassignFaces).toHaveBeenCalledWith({ sourceType: SourceType.MachineLearning });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.FacialRecognition,
          data: { id: face.id, deferred: false },
        },
      ]);
      expect(mocks.person.delete).toHaveBeenCalledWith([person.personGroupId], undefined);
      expect(mocks.person.deleteEmptyGroups).toHaveBeenCalledWith();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(person.thumbnailPath);
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'asset_face' });
      expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true, table: 'person' });
    });
  });

  describe('handleFaceRecheck', () => {
    it('should save every score and delete the faces below minVerifyScore', async () => {
      const [kept, failing] = [newUuid(), newUuid()];
      mocks.person.getFacesForRecheck.mockResolvedValue([storedFace(kept, 0), storedFace(failing, 500)]);
      mocks.machineLearning.verifyStoredFaces.mockResolvedValue([0.8, 0.2]);
      // no preview to detect on again, so nothing can rescue the failing face
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(void 0);
      mocks.person.deleteFacesFailingRecheck.mockResolvedValue(1);

      await expect(sut.handleFaceRecheck({ id: 'asset-1' })).resolves.toBe(JobStatus.Success);

      expect(mocks.machineLearning.verifyStoredFaces).toHaveBeenCalledWith(
        '/photos/a.jpg',
        expect.objectContaining({ modelName: 'buffalo_l' }),
        {
          boxes: [
            { x1: 0, y1: 100, x2: 100, y2: 200 },
            { x1: 500, y1: 100, x2: 600, y2: 200 },
          ],
          width: 4000,
          height: 3000,
        },
      );
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [],
        [],
        [],
        [
          { faceId: kept, verifyScore: 0.8 },
          { faceId: failing, verifyScore: 0.2 },
        ],
      );
      expect(mocks.person.deleteFacesFailingRecheck).toHaveBeenCalledWith([failing]);
    });

    it('should keep a face failing on its stored box when a passing fresh detection overlaps it', async () => {
      const asset = assetWithPreview(4000);
      const [rescued, gone] = [newUuid(), newUuid()];
      mocks.person.getFacesForRecheck.mockResolvedValue([storedFace(rescued, 500), storedFace(gone, 2000)]);
      mocks.machineLearning.verifyStoredFaces.mockResolvedValue([0.1, 0.1]);
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      // the preview is 400x300: a box at 52-62 overlaps the stored 500-600 face; the 0.4 one fails
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageWidth: 400,
        imageHeight: 300,
        gpuFallback: false,
        faces: [
          { boundingBox: { x1: 52, y1: 10, x2: 62, y2: 20 }, embedding: '[1]', score: 0.9, verifyScore: 0.7 },
          { boundingBox: { x1: 200, y1: 10, x2: 210, y2: 20 }, embedding: '[2]', score: 0.9, verifyScore: 0.4 },
        ],
      });
      mocks.person.deleteFacesFailingRecheck.mockResolvedValue(1);

      await sut.handleFaceRecheck({ id: asset.id });

      expect(mocks.machineLearning.detectFaces).toHaveBeenCalledWith(
        asset.files[0].path,
        expect.objectContaining({ verify: true }),
      );
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [],
        [],
        [],
        [
          { faceId: rescued, verifyScore: 0.7 },
          { faceId: gone, verifyScore: 0.1 },
        ],
      );
      expect(mocks.person.deleteFacesFailingRecheck).toHaveBeenCalledWith([gone]);
    });

    it('should change nothing when the ML service cannot line the boxes up', async () => {
      mocks.person.getFacesForRecheck.mockResolvedValue([storedFace(newUuid(), 0)]);
      mocks.machineLearning.verifyStoredFaces.mockResolvedValue(undefined);

      await expect(sut.handleFaceRecheck({ id: 'asset-1' })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
      expect(mocks.person.deleteFacesFailingRecheck).not.toHaveBeenCalled();
    });

    it('should skip an asset with no faces awaiting the re-check', async () => {
      mocks.person.getFacesForRecheck.mockResolvedValue([]);

      await expect(sut.handleFaceRecheck({ id: 'asset-1' })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.machineLearning.verifyStoredFaces).not.toHaveBeenCalled();
    });
  });

  describe('handleDetectFaces', () => {
    it('should skip if machine learning is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(sut.handleDetectFaces({ id: 'foo' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.asset.getByIds).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.get).toHaveBeenCalled();
    });

    it('should skip when no resize path', async () => {
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      await sut.handleDetectFaces({ id: asset.id });
      expect(mocks.machineLearning.detectFaces).not.toHaveBeenCalled();
    });

    it('should run the tiled pass and merge duplicate detections', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { tiling: { enabled: true, triggers: { minPass1Faces: 1 } } } },
      });
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif({ exifImageWidth: 4000, exifImageHeight: 3000 })
        .build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 300,
        imageWidth: 400,
        gpuFallback: false,
        faces: [{ boundingBox: { x1: 100, y1: 100, x2: 200, y2: 200 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
      });
      // same face as pass 1, scaled to the tiled source resolution
      mocks.machineLearning.detectFacesTiled.mockResolvedValue({
        imageHeight: 1500,
        imageWidth: 2000,
        faces: [{ boundingBox: { x1: 500, y1: 500, x2: 1000, y2: 1000 }, embedding: '[1, 2, 3, 4]', score: 0.8 }],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.machineLearning.detectFacesTiled).toHaveBeenCalledWith(
        asset.originalPath,
        expect.objectContaining({ minScore: 0.7, modelName: 'buffalo_l' }),
      );
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should apply minFaceSize in each pass own pixel space', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { tiling: { enabled: true, triggers: { minPass1Faces: 1 } } } },
      });
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif({ exifImageWidth: 4000, exifImageHeight: 3000 })
        .build();
      mocks.crypto.randomUUID.mockReturnValueOnce(newUuid()).mockReturnValueOnce(newUuid());
      // preview space: the 20px face is below the floor, the 100px face is kept
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 300,
        imageWidth: 400,
        gpuFallback: false,
        faces: [
          { boundingBox: { x1: 100, y1: 100, x2: 200, y2: 200 }, embedding: '[1, 2, 3, 4]', score: 0.9 },
          { boundingBox: { x1: 0, y1: 0, x2: 20, y2: 20 }, embedding: '[2, 3, 4, 5]', score: 0.85 },
        ],
      });
      // tiled source space: the 30px face is kept even though it maps to only 6 preview px;
      // the 20px face is below the floor in tiled space
      mocks.machineLearning.detectFacesTiled.mockResolvedValue({
        imageHeight: 1500,
        imageWidth: 2000,
        faces: [
          { boundingBox: { x1: 500, y1: 500, x2: 530, y2: 530 }, embedding: '[3, 4, 5, 6]', score: 0.8 },
          { boundingBox: { x1: 1000, y1: 1000, x2: 1020, y2: 1020 }, embedding: '[4, 5, 6, 7]', score: 0.75 },
        ],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            boundingBoxX1: 1000,
            boundingBoxY1: 1000,
            boundingBoxX2: 2000,
            boundingBoxY2: 2000,
          }),
          expect.objectContaining({
            boundingBoxX1: 1000,
            boundingBoxY1: 1000,
            boundingBoxX2: 1060,
            boundingBoxY2: 1060,
          }),
        ],
        [],
        [
          { faceId: expect.any(String), embedding: '[1, 2, 3, 4]' },
          { faceId: expect.any(String), embedding: '[3, 4, 5, 6]' },
        ],
      );
    });

    it('should hold preview faces to minFaceSize in original pixels and to the preview floor', async () => {
      const detect = {
        imageHeight: 300,
        imageWidth: 400,
        gpuFallback: false,
        faces: [
          // 25 preview px: 250 original px on a 4000px photo, 25 on a 400px one
          { boundingBox: { x1: 100, y1: 100, x2: 125, y2: 125 }, embedding: '[1, 2, 3, 4]', score: 0.9 },
          // 20 preview px: under the preview floor whatever the original size
          { boundingBox: { x1: 0, y1: 0, x2: 20, y2: 20 }, embedding: '[2, 3, 4, 5]', score: 0.9 },
        ],
      };
      mocks.machineLearning.detectFaces.mockResolvedValue(detect);
      mocks.person.refreshFaces.mockResolvedValue();

      const large = assetWithPreview(4000);
      mocks.crypto.randomUUID.mockReturnValueOnce(newUuid());
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(large));
      await sut.handleDetectFaces({ id: large.id });
      expect(mocks.person.refreshFaces).toHaveBeenLastCalledWith(
        [expect.objectContaining({ assetId: large.id })],
        [],
        [{ faceId: expect.any(String), embedding: '[1, 2, 3, 4]' }],
      );

      const small = assetWithPreview(400);
      mocks.person.refreshFaces.mockClear();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(small));
      await sut.handleDetectFaces({ id: small.id });
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
    });

    it('should drop faces that fail the re-check in both passes and store the score of kept faces', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { tiling: { enabled: true, triggers: { minPass1Faces: 1 } } } },
      });
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif({ exifImageWidth: 4000, exifImageHeight: 3000 })
        .build();
      mocks.crypto.randomUUID.mockReturnValueOnce(newUuid()).mockReturnValueOnce(newUuid());
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 300,
        imageWidth: 400,
        gpuFallback: false,
        faces: [
          {
            boundingBox: { x1: 100, y1: 100, x2: 200, y2: 200 },
            embedding: '[1, 2, 3, 4]',
            score: 0.9,
            verifyScore: 0.8,
          },
          { boundingBox: { x1: 0, y1: 0, x2: 60, y2: 60 }, embedding: '[2, 3, 4, 5]', score: 0.85, verifyScore: 0.03 },
        ],
      });
      mocks.machineLearning.detectFacesTiled.mockResolvedValue({
        imageHeight: 1500,
        imageWidth: 2000,
        faces: [
          {
            boundingBox: { x1: 1500, y1: 0, x2: 1560, y2: 60 },
            embedding: '[3, 4, 5, 6]',
            score: 0.8,
            verifyScore: 0.6,
          },
          {
            boundingBox: { x1: 0, y1: 1400, x2: 60, y2: 1460 },
            embedding: '[4, 5, 6, 7]',
            score: 0.8,
            verifyScore: 0.59,
          },
        ],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.machineLearning.detectFaces).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ verify: true }),
      );
      expect(mocks.machineLearning.detectFacesTiled).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ verify: true }),
      );
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ assetId: asset.id }), expect.objectContaining({ assetId: asset.id })],
        [],
        [
          { faceId: expect.any(String), embedding: '[1, 2, 3, 4]' },
          { faceId: expect.any(String), embedding: '[3, 4, 5, 6]' },
        ],
        [
          { faceId: expect.any(String), verifyScore: 0.8 },
          { faceId: expect.any(String), verifyScore: 0.6 },
        ],
      );
    });

    it('should not request or apply the re-check when minVerifyScore is 0', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { minVerifyScore: 0 } },
      });
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      mocks.crypto.randomUUID.mockReturnValueOnce(newUuid());
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 300,
        imageWidth: 400,
        gpuFallback: false,
        faces: [
          // an ML service asked not to re-check returns no verifyScore
          { boundingBox: { x1: 100, y1: 100, x2: 200, y2: 200 }, embedding: '[1, 2, 3, 4]', score: 0.9 },
        ],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.machineLearning.detectFaces).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ verify: false }),
      );
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ assetId: asset.id })],
        [],
        [{ faceId: expect.any(String), embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should keep a face the ML service did not re-check', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      mocks.crypto.randomUUID.mockReturnValueOnce(newUuid());
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 300,
        imageWidth: 400,
        gpuFallback: false,
        faces: [{ boundingBox: { x1: 100, y1: 100, x2: 200, y2: 200 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      // kept, and no score row is written for it
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ assetId: asset.id })],
        [],
        [{ faceId: expect.any(String), embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should map tiled detections through rotate edits and merge duplicates', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { tiling: { enabled: true, triggers: { minPass1Faces: 1 } } } },
      });
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif({ exifImageWidth: 1600, exifImageHeight: 2400 })
        .edit({ action: AssetEditAction.Rotate, parameters: { angle: 90 } })
        .build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      // pass 1 runs on the edited (rotated) preview
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 1600,
        imageWidth: 2400,
        gpuFallback: false,
        faces: [{ boundingBox: { x1: 500, y1: 200, x2: 800, y2: 400 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
      });
      // pass 2 runs on the raw portrait original; the same face in raw coordinates
      mocks.machineLearning.detectFacesTiled.mockResolvedValue({
        imageHeight: 2400,
        imageWidth: 1600,
        faces: [{ boundingBox: { x1: 200, y1: 1600, x2: 400, y2: 1900 }, embedding: '[1, 2, 3, 4]', score: 0.8 }],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.machineLearning.detectFacesTiled).toHaveBeenCalledWith(
        asset.originalPath,
        expect.objectContaining({ minScore: 0.7, modelName: 'buffalo_l' }),
      );
      // both passes found the same face, so it must be merged into one
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should map tiled detections through mirror edits and merge duplicates', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { tiling: { enabled: true, triggers: { minPass1Faces: 1 } } } },
      });
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif({ exifImageWidth: 2400, exifImageHeight: 1600 })
        .edit({ action: AssetEditAction.Mirror, parameters: { axis: MirrorAxis.Horizontal } })
        .build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 1600,
        imageWidth: 2400,
        gpuFallback: false,
        faces: [{ boundingBox: { x1: 600, y1: 200, x2: 900, y2: 500 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
      });
      mocks.machineLearning.detectFacesTiled.mockResolvedValue({
        imageHeight: 1600,
        imageWidth: 2400,
        faces: [{ boundingBox: { x1: 1500, y1: 200, x2: 1800, y2: 500 }, embedding: '[1, 2, 3, 4]', score: 0.8 }],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should apply exif orientation to tiled detections of unedited rotated photos', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { tiling: { enabled: true, triggers: { minPass1Faces: 1 } } } },
      });
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif({ exifImageWidth: 2400, exifImageHeight: 1600, orientation: '6' })
        .build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      // the preview is rendered orientation-applied (portrait)
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 2400,
        imageWidth: 1600,
        gpuFallback: false,
        faces: [{ boundingBox: { x1: 1100, y1: 1900, x2: 1400, y2: 2200 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
      });
      // pass 2 decodes the raw landscape pixels
      mocks.machineLearning.detectFacesTiled.mockResolvedValue({
        imageHeight: 1600,
        imageWidth: 2400,
        faces: [{ boundingBox: { x1: 1900, y1: 200, x2: 2200, y2: 500 }, embedding: '[1, 2, 3, 4]', score: 0.8 }],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should run the tiled pass on the fullsize file of non-decodable edited assets', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { tiling: { enabled: true, triggers: { minPass1Faces: 1 } } } },
      });
      const asset = AssetFactory.from({ originalFileName: 'IMG_1.nef' })
        .file({ type: AssetFileType.Preview })
        .file({ type: AssetFileType.FullSize })
        .exif({ exifImageWidth: 1600, exifImageHeight: 2400 })
        .edit({ action: AssetEditAction.Rotate, parameters: { angle: 90 } })
        .build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      const fullsizePath = asset.files.find((file) => file.type === AssetFileType.FullSize)!.path;
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 1600,
        imageWidth: 2400,
        gpuFallback: false,
        faces: [{ boundingBox: { x1: 500, y1: 200, x2: 800, y2: 400 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
      });
      mocks.machineLearning.detectFacesTiled.mockResolvedValue({
        imageHeight: 2400,
        imageWidth: 1600,
        faces: [{ boundingBox: { x1: 200, y1: 1600, x2: 400, y2: 1900 }, embedding: '[1, 2, 3, 4]', score: 0.8 }],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.machineLearning.detectFacesTiled).toHaveBeenCalledWith(
        fullsizePath,
        expect.objectContaining({ minScore: 0.7, modelName: 'buffalo_l' }),
      );
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should prefer the edited fullsize render for edited assets', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { tiling: { enabled: true, triggers: { minPass1Faces: 1 } } } },
      });
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .file({ type: AssetFileType.FullSize, isEdited: true })
        .exif({ exifImageWidth: 1600, exifImageHeight: 2400 })
        .edit({ action: AssetEditAction.Rotate, parameters: { angle: 90 } })
        .build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      const editedFullsizePath = asset.files.find((file) => file.type === AssetFileType.FullSize)!.path;
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 1600,
        imageWidth: 2400,
        gpuFallback: false,
        faces: [{ boundingBox: { x1: 500, y1: 200, x2: 800, y2: 400 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
      });
      // the edited fullsize render is upright and at twice the preview resolution
      mocks.machineLearning.detectFacesTiled.mockResolvedValue({
        imageHeight: 3200,
        imageWidth: 4800,
        faces: [{ boundingBox: { x1: 1000, y1: 400, x2: 1600, y2: 800 }, embedding: '[1, 2, 3, 4]', score: 0.8 }],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.machineLearning.detectFacesTiled).toHaveBeenCalledWith(
        editedFullsizePath,
        expect.objectContaining({ minScore: 0.7, modelName: 'buffalo_l' }),
      );
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should store detected faces in original-image space for edited assets', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif({ exifImageWidth: 1600, exifImageHeight: 2400 })
        .edit({ action: AssetEditAction.Rotate, parameters: { angle: 90 } })
        .build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 1600,
        imageWidth: 2400,
        gpuFallback: false,
        faces: [{ boundingBox: { x1: 500, y1: 200, x2: 800, y2: 400 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            id: face.id,
            assetId: asset.id,
            boundingBoxX1: 200,
            boundingBoxY1: 1600,
            boundingBoxX2: 400,
            boundingBoxY2: 1900,
            imageWidth: 1600,
            imageHeight: 2400,
          }),
        ],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should match faces stored in original-image space across runs', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif({ exifImageWidth: 1600, exifImageHeight: 2400 })
        .edit({ action: AssetEditAction.Rotate, parameters: { angle: 90 } })
        .face({
          boundingBoxX1: 200,
          boundingBoxY1: 1600,
          boundingBoxX2: 400,
          boundingBoxY2: 1900,
          imageWidth: 1600,
          imageHeight: 2400,
        })
        .build();
      // stored by a previous run: same face, but in original-image space
      const face = asset.faces[0];
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 1600,
        imageWidth: 2400,
        gpuFallback: false,
        faces: [{ boundingBox: { x1: 500, y1: 200, x2: 800, y2: 400 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      // the face is matched and kept untouched: no adds, no removals, no re-embedding
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
      expect(face.id).toBeDefined();
    });

    it('should handle no results', async () => {
      const start = Date.now();
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      const previewFile = asset.files[0].path;

      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 500,
        imageWidth: 400,
        faces: [],
        gpuFallback: false,
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      await sut.handleDetectFaces({ id: asset.id });
      expect(mocks.machineLearning.detectFaces).toHaveBeenCalledWith(
        previewFile,
        expect.objectContaining({ minScore: 0.7, modelName: 'buffalo_l' }),
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();

      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith({
        assetId: asset.id,
        facesRecognizedAt: expect.any(Date),
      });
      const facesRecognizedAt = mocks.asset.upsertJobStatus.mock.calls[0][0].facesRecognizedAt as Date;
      expect(facesRecognizedAt.getTime()).toBeGreaterThan(start);
    });

    it('should create a face with no person and queue recognition job', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.search.searchFaces.mockResolvedValue([getForFaceSearch(face, 0.7)]);
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.FacialRecognitionQueueAll, data: { force: false } },
        { name: JobName.FacialRecognition, data: { id: face.id } },
      ]);
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should save the re-check score of an existing face it detects again, without touching the face', async () => {
      const asset = AssetFactory.from().face().file({ type: AssetFileType.Preview }).exif().build();
      const { boundingBoxX1: x1, boundingBoxY1: y1, boundingBoxX2: x2, boundingBoxY2: y2 } = asset.faces[0];
      mocks.machineLearning.detectFaces.mockResolvedValue({
        faces: [{ boundingBox: { x1, y1, x2, y2 }, embedding: '[1, 2, 3, 4]', score: 0.9, verifyScore: 0.9 }],
        imageHeight: asset.faces[0].imageHeight,
        imageWidth: asset.faces[0].imageWidth,
        gpuFallback: false,
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [],
        [],
        [],
        [{ faceId: asset.faces[0].id, verifyScore: 0.9 }],
      );
    });

    it('should delete an existing face not among the new detected faces', async () => {
      const asset = AssetFactory.from().face().file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue({
        faces: [],
        imageHeight: 500,
        imageWidth: 400,
        gpuFallback: false,
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith([], [asset.faces[0].id], []);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should add new face and delete an existing face not among the new detected faces', async () => {
      const assetId = newUuid();
      const face = AssetFaceFactory.create({
        assetId,
        boundingBoxX1: 200,
        boundingBoxX2: 300,
        boundingBoxY1: 200,
        boundingBoxY2: 300,
      });
      const asset = AssetFactory.from({ id: assetId }).face().file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [asset.faces[0].id],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.FacialRecognitionQueueAll, data: { force: false } },
        { name: JobName.FacialRecognition, data: { id: face.id } },
      ]);
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should add embedding to matching metadata face', async () => {
      const face = AssetFaceFactory.create({ sourceType: SourceType.Exif });
      const asset = AssetFactory.from().face(face).file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith([], [], [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }]);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should add embedding to a loose metadata face wrapping the detection', async () => {
      // loose region (50,50)-(250,250) around the tight detection (100,100)-(200,200):
      // IoU is only 0.25, but the inner box is fully contained and centered, so the
      // detection must match the stored face instead of creating a wrapped duplicate
      const face = AssetFaceFactory.create({
        sourceType: SourceType.Exif,
        boundingBoxX1: 50,
        boundingBoxY1: 50,
        boundingBoxX2: 250,
        boundingBoxY2: 250,
      });
      const asset = AssetFactory.from().face(face).file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue({
        faces: [{ boundingBox: { x1: 100, y1: 100, x2: 200, y2: 200 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
        imageHeight: 500,
        imageWidth: 400,
        gpuFallback: false,
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith([], [], [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }]);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('should match metadata face stored at a different resolution', async () => {
      const face = AssetFaceFactory.create({
        sourceType: SourceType.Exif,
        imageWidth: 2736,
        imageHeight: 3648,
        boundingBoxX1: 1225,
        boundingBoxY1: 1453,
        boundingBoxX2: 1436,
        boundingBoxY2: 1732,
      });
      const asset = AssetFactory.from().face(face).file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageWidth: 1440,
        imageHeight: 1920,
        faces: [{ boundingBox: { x1: 645, y1: 765, x2: 756, y2: 912 }, embedding: '[1, 2, 3, 4]', score: 0.9 }],
        gpuFallback: false,
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith([], [], [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }]);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('should prefer metadata face over overlapping machine learning face', async () => {
      const mlFace = AssetFaceFactory.create({
        imageWidth: 1440,
        imageHeight: 1920,
        boundingBoxX1: 645,
        boundingBoxY1: 765,
        boundingBoxX2: 756,
        boundingBoxY2: 912,
      });
      const exifFace = AssetFaceFactory.create({
        sourceType: SourceType.Exif,
        imageWidth: 2736,
        imageHeight: 3648,
        boundingBoxX1: 1225,
        boundingBoxY1: 1453,
        boundingBoxX2: 1436,
        boundingBoxY2: 1732,
      });
      const asset = AssetFactory.from()
        .face(mlFace)
        .face(exifFace)
        .file({ type: AssetFileType.Preview })
        .exif()
        .build();
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(mlFace));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [],
        [mlFace.id],
        [{ faceId: exifFace.id, embedding: '[1, 2, 3, 4]' }],
      );
    });

    it('should not add embedding to non-matching metadata face', async () => {
      const assetId = newUuid();
      const face = AssetFaceFactory.create({ assetId, sourceType: SourceType.Exif });
      const asset = AssetFactory.from({ id: assetId }).file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.crypto.randomUUID.mockReturnValue(face.id);

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.FacialRecognitionQueueAll, data: { force: false } },
        { name: JobName.FacialRecognition, data: { id: face.id } },
      ]);
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should not push duplicate embeddings when multiple detections match the same stored face', async () => {
      const mlFace = AssetFaceFactory.create();
      const exifFace = AssetFaceFactory.create({
        sourceType: SourceType.Exif,
        boundingBoxX1: 300,
        boundingBoxX2: 400,
        boundingBoxY1: 100,
        boundingBoxY2: 200,
      });
      const asset = AssetFactory.from()
        .face(mlFace)
        .face(exifFace)
        .file({ type: AssetFileType.Preview })
        .exif()
        .build();
      // first two detections both overlap the stored ML face (IoU 0.65 each, 0.41 between
      // themselves so both survive the merge); the third lands on the exif face
      mocks.machineLearning.detectFaces.mockResolvedValue({
        faces: [
          { boundingBox: { x1: 79, y1: 100, x2: 179, y2: 200 }, embedding: '[1, 2, 3, 4]', score: 0.9 },
          { boundingBox: { x1: 121, y1: 100, x2: 221, y2: 200 }, embedding: '[2, 3, 4, 5]', score: 0.85 },
          { boundingBox: { x1: 300, y1: 100, x2: 400, y2: 200 }, embedding: '[3, 4, 5, 6]', score: 0.8 },
        ],
        imageHeight: 500,
        imageWidth: 400,
        gpuFallback: false,
      });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      // the ML face is claimed once and never re-embedded; only the coincident exif-face
      // detection yields an embedding — a second push for the same faceId would violate
      // the face_search primary key
      expect(mocks.person.refreshFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [],
        [],
        [{ faceId: exifFace.id, embedding: '[3, 4, 5, 6]' }],
      );
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });
  });

  describe('handleRecognizeFaces', () => {
    it('should fail if face does not exist', async () => {
      expect(await sut.handleRecognizeFaces({ id: 'unknown-face' })).toBe(JobStatus.Failed);

      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
      expect(mocks.person.create).not.toHaveBeenCalled();
    });

    it('should fail if face does not have asset', async () => {
      const face = AssetFaceFactory.create();
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, null));

      expect(await sut.handleRecognizeFaces({ id: face.id })).toBe(JobStatus.Failed);

      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
      expect(mocks.person.create).not.toHaveBeenCalled();
    });

    it('should skip if face already has an assigned person', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.from({ assetId: asset.id }).person().build();
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, asset));

      expect(await sut.handleRecognizeFaces({ id: face.id })).toBe(JobStatus.Skipped);

      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
      expect(mocks.person.create).not.toHaveBeenCalled();
    });

    it('should match existing person', async () => {
      const asset = AssetFactory.create();

      const [noPerson1, noPerson2, primaryFace, face] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.create(),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId }).build(),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId }).build(),
      ];

      const faces = [
        getForFaceSearch(noPerson1, 0),
        getForFaceSearch(primaryFace, 0.2),
        getForFaceSearch(noPerson2, 0.3),
        getForFaceSearch(face, 0.4),
      ];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson1, asset));
      mocks.person.getByGroupId.mockResolvedValue(primaryFace.person!);
      mocks.person.create.mockResolvedValue(primaryFace.person!);

      await sut.handleRecognizeFaces({ id: noPerson1.id });

      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.arrayContaining([noPerson1.id]),
        newPersonGroupId: primaryFace.person!.personGroupId,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.not.arrayContaining([face.id]),
        newPersonGroupId: primaryFace.person!.personGroupId,
      });
    });

    it('should match existing person if their birth date is unknown', async () => {
      const asset = AssetFactory.create();
      const [noPerson, face, faceWithBirthDate] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId }).build(),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId, birthDate: newDate() }).build(),
      ];

      const faces = [
        getForFaceSearch(noPerson, 0),
        getForFaceSearch(face, 0.2),
        getForFaceSearch(faceWithBirthDate, 0.3),
      ];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.getByGroupId.mockResolvedValue(face.person!);
      mocks.person.create.mockResolvedValue(face.person!);

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.arrayContaining([noPerson.id]),
        newPersonGroupId: face.person!.personGroupId,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.not.arrayContaining([face.id]),
        newPersonGroupId: face.person!.personGroupId,
      });
    });

    it('should match existing person if their birth date is before file creation', async () => {
      const asset = AssetFactory.create();
      const [noPerson, face, faceWithBirthDate] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId }).build(),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId, birthDate: newDate() }).build(),
      ];

      const faces = [
        getForFaceSearch(noPerson, 0),
        getForFaceSearch(faceWithBirthDate, 0.2),
        getForFaceSearch(face, 0.3),
      ];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.getByGroupId.mockResolvedValue(faceWithBirthDate.person!);
      mocks.person.create.mockResolvedValue(face.person!);

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.arrayContaining([noPerson.id]),
        newPersonGroupId: faceWithBirthDate.person!.personGroupId,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.not.arrayContaining([face.id]),
        newPersonGroupId: faceWithBirthDate.person!.personGroupId,
      });
    });

    it('should create a new person if the face is a core point with no person', async () => {
      const asset = AssetFactory.create();
      const [noPerson1, noPerson2] = [AssetFaceFactory.create({ assetId: asset.id }), AssetFaceFactory.create()];
      const person = PersonFactory.create();

      const faces = [getForFaceSearch(noPerson1, 0), getForFaceSearch(noPerson2, 0.3)];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson1, asset));
      mocks.person.createGroup.mockResolvedValue(PersonGroupFactory.create({ id: person.personGroupId }));
      mocks.person.create.mockResolvedValue(person);

      await sut.handleRecognizeFaces({ id: noPerson1.id });

      expect(mocks.person.createGroup).toHaveBeenCalledWith(asset.ownerId);
      expect(mocks.person.create).toHaveBeenCalledWith({
        ownerId: asset.ownerId,
        faceAssetId: noPerson1.id,
        personGroupId: person.personGroupId,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: [noPerson1.id],
        newPersonGroupId: person.personGroupId,
      });
    });

    it('should create a person in the matched group when the match belongs to another user', async () => {
      const asset = AssetFactory.create();
      const [noPerson, otherOwnerFace] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person().build(),
      ];
      const person = PersonFactory.create({
        ownerId: asset.ownerId,
        personGroupId: otherOwnerFace.person!.personGroupId,
      });

      const faces = [getForFaceSearch(noPerson, 0), getForFaceSearch(otherOwnerFace, 0.2)];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.create.mockResolvedValue(person);

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.createGroup).not.toHaveBeenCalled();
      expect(mocks.person.create).toHaveBeenCalledWith({
        ownerId: asset.ownerId,
        faceAssetId: noPerson.id,
        personGroupId: otherOwnerFace.person!.personGroupId,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: [noPerson.id],
        newPersonGroupId: otherOwnerFace.person!.personGroupId,
      });
      expect(mocks.person.getNameImportCandidates).not.toHaveBeenCalled();
    });

    it('should create a person with a name imported from another account', async () => {
      const asset = AssetFactory.create();
      const [noPerson, otherOwnerFace] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person().build(),
      ];
      const person = PersonFactory.create({
        ownerId: asset.ownerId,
        personGroupId: otherOwnerFace.person!.personGroupId,
      });

      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { importNamesFromOtherAccounts: true, minFaces: 1 } },
      });
      mocks.search.searchFaces.mockResolvedValue([
        getForFaceSearch(noPerson, 0),
        getForFaceSearch(otherOwnerFace, 0.2),
      ]);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.getNameImportCandidates.mockResolvedValue([
        { name: 'John Doe', email: 'source@example.com', assetCount: 5 },
      ]);
      mocks.person.create.mockResolvedValue(person);

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.getNameImportCandidates).toHaveBeenCalledWith({
        personGroupId: otherOwnerFace.person!.personGroupId,
        excludeOwnerId: asset.ownerId,
      });
      expect(mocks.person.create).toHaveBeenCalledWith({
        ownerId: asset.ownerId,
        faceAssetId: noPerson.id,
        personGroupId: otherOwnerFace.person!.personGroupId,
        name: 'John Doe [[assigned from source@example.com]]',
      });
    });

    it('should import a name into an existing unnamed person', async () => {
      const asset = AssetFactory.create();
      const noPerson = AssetFaceFactory.create({ assetId: asset.id });
      const personFace = AssetFaceFactory.from().person({ ownerId: asset.ownerId, name: '' }).build();

      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { importNamesFromOtherAccounts: true, minFaces: 1 } },
      });
      mocks.search.searchFaces.mockResolvedValue([getForFaceSearch(noPerson, 0), getForFaceSearch(personFace, 0.2)]);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.getByGroupId.mockResolvedValue(personFace.person!);
      mocks.person.getNameImportCandidates.mockResolvedValue([
        { name: 'John Doe', email: 'source@example.com', assetCount: 5 },
      ]);

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: asset.ownerId,
        personGroupId: personFace.person!.personGroupId,
        name: 'John Doe [[assigned from source@example.com]]',
      });
    });

    it('should leave a new person unnamed when only suffixed name sources were filtered out', async () => {
      const asset = AssetFactory.create();
      const [noPerson, otherOwnerFace] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person().build(),
      ];
      const person = PersonFactory.create({
        ownerId: asset.ownerId,
        personGroupId: otherOwnerFace.person!.personGroupId,
      });

      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { importNamesFromOtherAccounts: true, minFaces: 1 } },
      });
      mocks.search.searchFaces.mockResolvedValue([
        getForFaceSearch(noPerson, 0),
        getForFaceSearch(otherOwnerFace, 0.2),
      ]);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.getNameImportCandidates.mockResolvedValue([]);
      mocks.person.create.mockResolvedValue(person);

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.create).toHaveBeenCalledWith({
        ownerId: asset.ownerId,
        faceAssetId: noPerson.id,
        personGroupId: otherOwnerFace.person!.personGroupId,
      });
    });

    it('should use the first, highest-ranked name import candidate', async () => {
      const asset = AssetFactory.create();
      const [noPerson, otherOwnerFace] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person().build(),
      ];

      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: { facialRecognition: { importNamesFromOtherAccounts: true, minFaces: 1 } },
      });
      mocks.search.searchFaces.mockResolvedValue([
        getForFaceSearch(noPerson, 0),
        getForFaceSearch(otherOwnerFace, 0.2),
      ]);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.getNameImportCandidates.mockResolvedValue([
        { name: 'Most Photos', email: 'winner@example.com', assetCount: 10 },
        { name: 'Fewer Photos', email: 'other@example.com', assetCount: 2 },
      ]);
      mocks.person.create.mockResolvedValue(PersonFactory.create());

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Most Photos [[assigned from winner@example.com]]' }),
      );
    });

    it('should not queue face with no matches', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      const faces = [getForFaceSearch(face, 0)];

      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, asset));
      mocks.person.create.mockResolvedValue(PersonFactory.create());

      await sut.handleRecognizeFaces({ id: face.id });

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.search.searchFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should defer non-core faces to end of queue', async () => {
      const asset = AssetFactory.create();
      const [noPerson1, noPerson2] = [AssetFaceFactory.create({ assetId: asset.id }), AssetFaceFactory.create()];

      const faces = [getForFaceSearch(noPerson1, 0), getForFaceSearch(noPerson2, 0.4)];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 3 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson1, asset));
      mocks.person.create.mockResolvedValue(PersonFactory.create());

      await sut.handleRecognizeFaces({ id: noPerson1.id });

      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FacialRecognition,
        data: { id: noPerson1.id, deferred: true },
      });
      expect(mocks.search.searchFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should not assign person to deferred non-core face with no matching person', async () => {
      const asset = AssetFactory.create();
      const [noPerson1, noPerson2] = [AssetFaceFactory.create({ assetId: asset.id }), AssetFaceFactory.create()];

      const faces = [getForFaceSearch(noPerson1, 0), getForFaceSearch(noPerson2, 0.4)];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 3 } } });
      mocks.search.searchFaces.mockResolvedValueOnce(faces).mockResolvedValueOnce([]);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson1, asset));
      mocks.person.create.mockResolvedValue(PersonFactory.create());

      await sut.handleRecognizeFaces({ id: noPerson1.id, deferred: true });

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.search.searchFaces).toHaveBeenCalledTimes(2);
      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });
  });

  describe('getStatistics', () => {
    it('should get correct number of person', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];

      mocks.person.getStatistics.mockResolvedValue({ assets: 3 });
      mocks.partner.getAll.mockResolvedValue([]);
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));
      await expect(sut.getStatistics(auth, person.personGroupId)).resolves.toEqual({ assets: 3 });
      expect(mocks.person.getStatistics).toHaveBeenCalledWith(person.personGroupId, {
        ownerId: auth.user.id,
        partnerIds: [],
      });
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(auth.user.id, new Set(ids), PERSON_READ_ROLES);
    });

    it('should include all partners that are shown in the timeline', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();
      const ids = [{ personGroupId: person.personGroupId, ownerId: auth.user.id }];
      const inTimeline = UserFactory.create();
      const notInTimeline = UserFactory.create();

      mocks.person.getStatistics.mockResolvedValue({ assets: 3 });
      mocks.partner.getAll.mockResolvedValue([
        getForPartner(PartnerFactory.from({ inTimeline: true }).sharedBy(inTimeline).sharedWith(auth.user).build()),
        getForPartner(PartnerFactory.from({ inTimeline: false }).sharedBy(notInTimeline).sharedWith(auth.user).build()),
      ]);
      mocks.access.person.checkAccess.mockResolvedValue(new Set(ids));
      await expect(sut.getStatistics(auth, person.personGroupId)).resolves.toEqual({ assets: 3 });
      expect(mocks.person.getStatistics).toHaveBeenCalledWith(person.personGroupId, {
        ownerId: auth.user.id,
        partnerIds: [inTimeline.id, notInTimeline.id],
      });
    });

    it('should require person.read permission', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      await expect(sut.getStatistics(auth, person.personGroupId)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.person.getStatistics).not.toHaveBeenCalled();
      expect(mocks.access.person.checkAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set([{ personGroupId: person.personGroupId, ownerId: auth.user.id }]),
        PERSON_READ_ROLES,
      );
    });
  });

  describe('upsertPeopleUsers', () => {
    it('should reject sharing a person with yourself', async () => {
      const auth = AuthFactory.create();

      await expect(
        sut.upsertPeopleUsers(auth, {
          personIds: [newUuid()],
          sharedWithIds: [auth.user.id],
          role: PersonUserRole.Read,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.personUser.createAll).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should share the given people', async () => {
      const auth = AuthFactory.create();
      const user = UserFactory.create({ id: auth.user.id });
      const sharedWith = UserFactory.create({ clusterGroupId: user.clusterGroupId });
      const personId = newUuid();

      mocks.access.person.checkAccess.mockResolvedValue(new Set([{ personGroupId: personId, ownerId: auth.user.id }]));
      mocks.user.get.mockResolvedValue(user);
      mocks.clusterGroup.getUsers.mockResolvedValue([user, sharedWith]);
      mocks.personUser.createAll.mockResolvedValue([]);

      await sut.upsertPeopleUsers(auth, {
        personIds: [personId],
        sharedWithIds: [sharedWith.id],
        role: PersonUserRole.Read,
      });

      expect(mocks.personUser.createAllForOwner).not.toHaveBeenCalled();
      expect(mocks.personUser.createAll).toHaveBeenCalledWith([
        { personGroupId: personId, sharedById: auth.user.id, sharedWithId: sharedWith.id, role: PersonUserRole.Read },
      ]);
    });

    it('should share every person owned by the user when type is everyone', async () => {
      const auth = AuthFactory.create();
      const user = UserFactory.create({ id: auth.user.id });
      const sharedWith = UserFactory.create({ clusterGroupId: user.clusterGroupId });

      mocks.user.get.mockResolvedValue(user);
      mocks.clusterGroup.getUsers.mockResolvedValue([user, sharedWith]);
      mocks.personUser.createAllForOwner.mockResolvedValue([]);

      await sut.upsertPeopleUsers(auth, {
        type: PeopleUsersUpsertType.Everyone,
        sharedWithIds: [sharedWith.id],
        role: PersonUserRole.Write,
      });

      expect(mocks.access.person.checkAccess).not.toHaveBeenCalled();
      expect(mocks.personUser.createAll).not.toHaveBeenCalled();
      expect(mocks.personUser.createAllForOwner).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        sharedWithIds: [sharedWith.id],
        role: PersonUserRole.Write,
      });
    });

    it('should tell the owner and the users it was shared with', async () => {
      const auth = AuthFactory.create();
      const user = UserFactory.create({ id: auth.user.id });
      const sharedWith = UserFactory.create({ clusterGroupId: user.clusterGroupId });
      const personGroupId = newUuid();
      const share = { personGroupId, sharedById: auth.user.id, sharedWithId: sharedWith.id, role: PersonUserRole.Read };
      mocks.access.person.checkAccess.mockResolvedValue(new Set([{ personGroupId, ownerId: auth.user.id }]));
      mocks.user.get.mockResolvedValue(user);
      mocks.clusterGroup.getUsers.mockResolvedValue([user, sharedWith]);
      mocks.personUser.createAll.mockResolvedValue([
        { ...share, createdAt: newDate(), updatedAt: newDate(), updateId: newUuidV7() },
      ]);

      await sut.upsertPeopleUsers(auth, {
        personIds: [personGroupId],
        sharedWithIds: [sharedWith.id],
        role: share.role,
      });

      expectResourceEvents(mocks, {
        userIds: [auth.user.id, sharedWith.id],
        changed: [Resource.people(), Resource.searchPerson()],
      });
    });

    it('should not tell anyone when nothing was shared', async () => {
      const auth = AuthFactory.create();
      const user = UserFactory.create({ id: auth.user.id });
      const sharedWith = UserFactory.create({ clusterGroupId: user.clusterGroupId });
      mocks.user.get.mockResolvedValue(user);
      mocks.clusterGroup.getUsers.mockResolvedValue([user, sharedWith]);
      mocks.personUser.createAllForOwner.mockResolvedValue([]);

      await sut.upsertPeopleUsers(auth, {
        type: PeopleUsersUpsertType.Everyone,
        sharedWithIds: [sharedWith.id],
        role: PersonUserRole.Read,
      });

      expect(mocks.resource.send).not.toHaveBeenCalled();
    });
  });

  describe('removeUsersFromPeople', () => {
    it('should not tell anyone without update access', async () => {
      await expect(
        sut.removeUsersFromPeople(AuthFactory.create(), [{ personId: newUuid(), sharedWithId: newUuid() }]),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.personUser.deleteAll).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should tell the owner and the users that lost access', async () => {
      const auth = AuthFactory.create();
      const [removed, kept, neverShared] = [UserFactory.create(), UserFactory.create(), UserFactory.create()];
      const personId = newUuid();
      mocks.access.person.checkAccess.mockResolvedValue(new Set([{ personGroupId: personId, ownerId: auth.user.id }]));
      mocks.personUser.searchPeopleUsers.mockResolvedValue([
        newPersonShare({ personId, sharedById: auth.user.id, sharedWithId: removed.id }),
        newPersonShare({ personId, sharedById: auth.user.id, sharedWithId: kept.id }),
      ]);
      mocks.personUser.deleteAll.mockResolvedValue();

      await sut.removeUsersFromPeople(auth, [
        { personId, sharedWithId: removed.id },
        { personId, sharedWithId: neverShared.id },
      ]);

      expect(mocks.personUser.searchPeopleUsers).toHaveBeenCalledWith(auth.user.id, {
        direction: SharingDirection.SharedBy,
      });
      expectResourceEvents(mocks, {
        userIds: [auth.user.id, removed.id],
        changed: [Resource.people(), Resource.searchPerson()],
      });
    });

    it('should not tell anyone when nothing was shared', async () => {
      const auth = AuthFactory.create();
      const personId = newUuid();
      mocks.access.person.checkAccess.mockResolvedValue(new Set([{ personGroupId: personId, ownerId: auth.user.id }]));
      mocks.personUser.searchPeopleUsers.mockResolvedValue([]);
      mocks.personUser.deleteAll.mockResolvedValue();

      await sut.removeUsersFromPeople(auth, [{ personId, sharedWithId: newUuid() }]);

      expect(mocks.resource.send).not.toHaveBeenCalled();
    });

    it('should reject users outside the cluster group', async () => {
      const auth = AuthFactory.create();
      const user = UserFactory.create({ id: auth.user.id });
      const outsider = UserFactory.create();
      const personId = newUuid();

      mocks.access.person.checkAccess.mockResolvedValue(new Set([{ personGroupId: personId, ownerId: auth.user.id }]));
      mocks.user.get.mockResolvedValue(user);
      mocks.clusterGroup.getUsers.mockResolvedValue([user]);

      await expect(
        sut.upsertPeopleUsers(auth, { personIds: [personId], sharedWithIds: [outsider.id], role: PersonUserRole.Read }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.personUser.createAll).not.toHaveBeenCalled();
      expect(mocks.resource.send).not.toHaveBeenCalled();
    });
  });

  describe('mapFace', () => {
    it('should map a face', () => {
      const user = UserFactory.create();
      const person = PersonFactory.create({ ownerId: user.id });
      const face = AssetFaceFactory.from().person(person).build();

      expect(mapFaces(getForAssetFace(face))).toEqual({
        boundingBoxX1: 100,
        boundingBoxX2: 200,
        boundingBoxY1: 100,
        boundingBoxY2: 200,
        id: face.id,
        imageHeight: 500,
        imageWidth: 400,
        sourceType: SourceType.MachineLearning,
        person: mapPerson(person),
      });
    });

    it('should not map person if person is null', () => {
      expect(mapFaces(getForAssetFace(AssetFaceFactory.create())).person).toBeNull();
    });
  });
});
