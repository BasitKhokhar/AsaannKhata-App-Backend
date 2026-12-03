const prisma = require('../prisma/client');

const CATEGORIES = new Set(['app_bug', 'general_question', 'billing', 'account', 'feature_request', 'privacy', 'delete_account', 'play_store_policy', 'play_store_data_safety', 'play_store_permissions', 'play_store_billing', 'play_store_app_content', 'other']);

exports.info = async (req, res) => {
    try {
        const [contact, faqs] = await Promise.all([
            prisma.supportContact.findUnique({ where: { id: 1 }, select: { email: true, phone: true } }),
            prisma.supportFaq.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, question: true, answer: true } }),
        ]);
        return res.json({ contact: contact || { email: null, phone: null }, faqs });
    } catch (error) {
        console.error('Load support info error:', error);
        return res.status(500).json({ message: 'Unable to load support information' });
    }
};

exports.create = async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const category = String(req.body.category || '').trim();
    const subject = String(req.body.subject || '').trim();
    const message = String(req.body.message || '').trim();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'A valid email is required' });
    if (!CATEGORIES.has(category)) return res.status(400).json({ message: 'Select a valid support category' });
    if (!subject || subject.length > 160) return res.status(400).json({ message: 'Subject is required and must be 160 characters or fewer' });
    if (message.length < 10 || message.length > 5000) return res.status(400).json({ message: 'Message must be between 10 and 5000 characters' });

    try {
        const request = await prisma.supportRequest.create({
            data: { adminId: req.tenant.adminId, shopId: req.tenant.shopId || null, email, category, subject, message },
            select: { id: true, category: true, subject: true, status: true, createdAt: true },
        });
        console.log('[support] request created', { id: request.id, adminId: req.tenant.adminId, shopId: req.tenant.shopId, category });
        return res.status(201).json({ success: true, request });
    } catch (error) {
        console.error('Create support request error:', error);
        return res.status(500).json({ success: false, message: 'Unable to submit support request' });
    }
};

exports.updateStatus = async (req, res) => {
    const id = Number(req.params.id);
    const status = String(req.body.status || '').trim().toUpperCase();
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid support request id' });
    if (!['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'].includes(status)) return res.status(400).json({ message: 'Invalid support request status' });
    try {
        const request = await prisma.supportRequest.update({ where: { id }, data: { status } });
        return res.json({ success: true, request });
    } catch (error) {
        return res.status(error.code === 'P2025' ? 404 : 500).json({ message: error.code === 'P2025' ? 'Support request not found' : 'Unable to update support request' });
    }
};

function faqPayload(body) {
    const question = String(body.question || '').trim();
    const answer = String(body.answer || '').trim();
    const sortOrder = Number.isSafeInteger(Number(body.sortOrder)) ? Number(body.sortOrder) : 0;
    if (!question || question.length > 240 || !answer || answer.length > 10000) return { error: 'Question and answer are required; question must be 240 characters or fewer.' };
    return { question, answer, sortOrder, isActive: body.isActive !== false };
}

exports.listFaqs = async (req, res) => {
    try { return res.json({ rows: await prisma.supportFaq.findMany({ orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }) }); }
    catch (error) { return handleSupportError(res, 'List support FAQs error:', error); }
};

exports.createFaq = async (req, res) => {
    const payload = faqPayload(req.body);
    if (payload.error) return res.status(400).json({ message: payload.error });
    try { return res.status(201).json({ faq: await prisma.supportFaq.create({ data: payload }) }); }
    catch (error) { return handleSupportError(res, 'Create support FAQ error:', error); }
};

exports.updateFaq = async (req, res) => {
    const id = Number(req.params.id);
    const payload = faqPayload(req.body);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid FAQ id' });
    if (payload.error) return res.status(400).json({ message: payload.error });
    try { return res.json({ faq: await prisma.supportFaq.update({ where: { id }, data: payload }) }); }
    catch (error) { return res.status(error.code === 'P2025' ? 404 : 500).json({ message: error.code === 'P2025' ? 'FAQ not found' : 'Unable to update FAQ' }); }
};

exports.deleteFaq = async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid FAQ id' });
    try { await prisma.supportFaq.delete({ where: { id } }); return res.json({ success: true }); }
    catch (error) { return res.status(error.code === 'P2025' ? 404 : 500).json({ message: error.code === 'P2025' ? 'FAQ not found' : 'Unable to delete FAQ' }); }
};

exports.getContact = async (req, res) => {
    try { return res.json({ contact: await prisma.supportContact.findUnique({ where: { id: 1 } }) || { id: 1, email: '', phone: '' } }); }
    catch (error) { return handleSupportError(res, 'Get support contact error:', error); }
};

exports.updateContact = async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const phone = String(req.body.phone || '').trim();
    if (email && !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ message: 'Enter a valid support email.' });
    if (phone.length > 40) return res.status(400).json({ message: 'Support phone number is too long.' });
    try { return res.json({ contact: await prisma.supportContact.upsert({ where: { id: 1 }, create: { id: 1, email: email || null, phone: phone || null }, update: { email: email || null, phone: phone || null } }) }); }
    catch (error) { return handleSupportError(res, 'Update support contact error:', error); }
};

function handleSupportError(res, label, error) {
    console.error(label, error);
    return res.status(500).json({ message: 'Unable to update support content' });
}

