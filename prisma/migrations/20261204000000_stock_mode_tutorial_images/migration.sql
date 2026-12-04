CREATE TABLE `StockModeTutorialImage` (
  `stockType` VARCHAR(20) NOT NULL,
  `imageUrl` TEXT NULL,
  `sortOrder` INTEGER NOT NULL DEFAULT 0,
  `isActive` BOOLEAN NOT NULL DEFAULT false,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  INDEX `StockModeTutorialImage_isActive_sortOrder_idx` (`isActive`, `sortOrder`),
  PRIMARY KEY (`stockType`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO `StockModeTutorialImage` (`stockType`, `sortOrder`, `isActive`, `updatedAt`) VALUES
  ('QUANTITY', 0, false, CURRENT_TIMESTAMP(3)),
  ('AREA', 1, false, CURRENT_TIMESTAMP(3)),
  ('LENGTH', 2, false, CURRENT_TIMESTAMP(3)),
  ('PACK', 3, false, CURRENT_TIMESTAMP(3)),
  ('LIQUID', 4, false, CURRENT_TIMESTAMP(3)),
  ('WEIGHT', 5, false, CURRENT_TIMESTAMP(3));