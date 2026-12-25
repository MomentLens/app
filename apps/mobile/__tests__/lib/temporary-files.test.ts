import { beforeEach, expect, it, jest } from '@jest/globals';

import { clearTemporaryFiles } from '@/lib/temporary-files';

let mockEntries: { name: string; delete(): void }[] = [];
let mockUnreadable = false;
const mockDeleted: string[] = [];
let mockStuck = '';
jest.mock('expo-file-system', () => {
  class MockFile {
    name: string;
    constructor(name: string) {
      this.name = name;
    }
    delete() {
      if (this.name === mockStuck) throw new Error('busy');
      mockDeleted.push(this.name);
    }
  }
  class MockDirectory {
    name: string;
    constructor(name: string) {
      this.name = name;
    }
    delete() {
      mockDeleted.push(this.name);
    }
  }
  return {
    File: MockFile,
    Directory: MockDirectory,
    Paths: {
      cache: {
        list: () => {
          if (mockUnreadable) throw new Error('unreadable');
          return mockEntries;
        },
      },
    },
  };
});
const { File, Directory } =
  jest.requireMock<Record<'File' | 'Directory', new (name: string) => (typeof mockEntries)[0]>>(
    'expo-file-system',
  );

beforeEach(() => {
  mockDeleted.length = 0;
  mockStuck = '';
  mockUnreadable = false;
  mockEntries = [
    new File('download-user-a-1.jpg'),
    new File('move-user-a-2.jpg'),
    new File('venue-check-in-3.png'),
    // A photo on its way to the gallery, the image cache and other libraries' files stay.
    new File('MomentLens_4.jpg'),
    new Directory('image_manager_disk_cache'),
    new Directory('move-not-a-file'),
  ];
});

it('deletes what a save, a share, a move or a printed code left behind, and nothing else', () => {
  clearTemporaryFiles();
  expect(mockDeleted).toEqual([
    'download-user-a-1.jpg',
    'move-user-a-2.jpg',
    'venue-check-in-3.png',
  ]);
});

it('goes on past a file that cannot be deleted, and never stops a logout', () => {
  mockStuck = 'download-user-a-1.jpg';
  clearTemporaryFiles();
  expect(mockDeleted).toEqual(['move-user-a-2.jpg', 'venue-check-in-3.png']);
  mockUnreadable = true;
  expect(() => clearTemporaryFiles()).not.toThrow();
});
