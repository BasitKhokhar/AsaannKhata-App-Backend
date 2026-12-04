const prisma = require('../prisma/client');
const { uploadImageFromBuffer } = require('../utils/bucketStorage');

const STOCK_TYPES = ['QUANTITY', 'AREA', 'LENGTH', 'PACK', 'LIQUID', 'WEIGHT'];
const DEFAULT_ORDER = Object.fromEntries(STOCK_TYPES.map((stockType, sortOrder) => [stockType, sortOrder]));

function serialize(image) {
  return {
    stockType: image.stockType,
    imageUrl: image.imageUrl,
    sortOrder: image.sortOrder,
    isActive: image.isActive,
    updatedAt: image.updatedAt.toISOString(),
  };
}

exports.listForMobile = async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const images = await prisma.stockModeTutorialImage.findMany({ orderBy: [{ sortOrder: 'asc' }, { stockType: 'asc' }] });
    return res.json({ images: images.map(serialize) });
  } catch (error) {
    console.error('listStockModeTutorialImages:', error.message);
    return res.status(503).json({ message: 'Stock mode guides are temporarily unavailable.' });
  }
};

exports.listForSuperAdmin = async (_req, res) => {
  try {
    const images = await prisma.stockModeTutorialImage.findMany({ orderBy: [{ sortOrder: 'asc' }, { stockType: 'asc' }] });
    return res.json({ images: images.map(serialize) });
  } catch (error) {
    console.error('listStockModeTutorialImagesForSuperAdmin:', error.message);
    return res.status(500).json({ message: 'Unable to load stock mode guides.' });
  }
};

exports.save = async (req, res) => {
  const stockType = String(req.params.stockType || '').toUpperCase();
  if (!STOCK_TYPES.includes(stockType)) return res.status(400).json({ message: 'Invalid stock type.' });

  const existing = await prisma.stockModeTutorialImage.findUnique({ where: { stockType } });
  const imageUrl = req.body?.imageUrl === undefined ? existing?.imageUrl || '' : String(req.body.imageUrl).trim();
  if (imageUrl) {
    let parsedUrl;
    try { parsedUrl = new URL(imageUrl); } catch { return res.status(400).json({ message: 'A valid HTTPS image URL is required.' }); }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
      return res.status(400).json({ message: 'Image URL must use HTTPS.' });
    }
  }

  const sortOrder = req.body?.sortOrder === undefined ? DEFAULT_ORDER[stockType] : Number(req.body.sortOrder);
  if (!Number.isSafeInteger(sortOrder) || sortOrder < 0 || sortOrder > 10000) {
    return res.status(400).json({ message: 'sortOrder must be an integer from 0 to 10000.' });
  }
  const isActive = req.body?.isActive === undefined ? true : req.body.isActive;
  if (typeof isActive !== 'boolean') return res.status(400).json({ message: 'isActive must be a boolean.' });

  try {
    const image = await prisma.stockModeTutorialImage.upsert({
      where: { stockType },
      create: { stockType, imageUrl, sortOrder, isActive },
      update: { imageUrl, sortOrder, isActive },
    });
    return res.json({ image: serialize(image) });
  } catch (error) {
    console.error('saveStockModeTutorialImage:', error.message);
    return res.status(500).json({ message: 'Unable to save stock mode guide.' });
  }
};

exports.upload = async (req, res) => {
  const stockType = String(req.params.stockType || '').toUpperCase();
  if (!STOCK_TYPES.includes(stockType)) return res.status(400).json({ message: 'Invalid stock type.' });
  if (!req.file?.buffer) return res.status(400).json({ message: 'An image file is required.' });
  try {
    const existing = await prisma.stockModeTutorialImage.findUnique({ where: { stockType } });
    const sortOrder = req.body?.sortOrder === undefined ? existing?.sortOrder ?? DEFAULT_ORDER[stockType] : Number(req.body.sortOrder);
    if (!Number.isSafeInteger(sortOrder) || sortOrder < 0 || sortOrder > 10000) {
      return res.status(400).json({ message: 'sortOrder must be an integer from 0 to 10000.' });
    }
    const isActive = req.body?.isActive === undefined
      ? existing?.isActive ?? true
      : req.body.isActive === 'true' || req.body.isActive === true;
    if (req.body?.isActive !== undefined && !['true', 'false', true, false].includes(req.body.isActive)) {
      return res.status(400).json({ message: 'isActive must be a boolean.' });
    }
    const imageUrl = await uploadImageFromBuffer(req.file.buffer, req.file.mimetype, req.file.originalname);
    const image = await prisma.stockModeTutorialImage.upsert({
      where: { stockType },
      create: { stockType, imageUrl, sortOrder, isActive },
      update: { imageUrl, sortOrder, isActive },
    });
    return res.json({ image: serialize(image) });
  } catch (error) {
    console.error('uploadStockModeTutorialImage:', error.message);
    return res.status(500).json({ message: 'Unable to upload and save stock mode image.' });
  }
};

exports.remove = async (req, res) => {
  const stockType = String(req.params.stockType || '').toUpperCase();
  if (!STOCK_TYPES.includes(stockType)) return res.status(400).json({ message: 'Invalid stock type.' });
  try {
    const image = await prisma.stockModeTutorialImage.update({
      where: { stockType },
      data: { imageUrl: null, isActive: false },
    });
    return res.json({ image: serialize(image) });
  } catch (error) {
    if (error.code === 'P2025') return res.status(404).json({ message: 'Stock mode guide not found.' });
    console.error('removeStockModeTutorialImage:', error.message);
    return res.status(500).json({ message: 'Unable to remove stock mode guide.' });
  }
};
