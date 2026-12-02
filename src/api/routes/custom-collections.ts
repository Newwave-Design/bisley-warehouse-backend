/**
 * Custom collections API (Proovia, MP Services). The warehouse screen and the customer desk share it.
 */
import express, { Response } from 'express';
import { authMiddleware, AuthRequest } from '../../middleware/auth.js';
import { actorName } from '../../lib/pick-list-events.js';
import { MAX_LABEL_PDF_BYTES, cleanLabelUpload, looksLikePdf } from '../../lib/sgk-label-files.js';
import {
  CustomCollectionError, addLabel, cancelCustomCollection, createCustomCollection, deleteLabel, dueCount,
  getCustomCollection, labelJobs, labelPdf, listCustomCollections, markCollected, saveLabelJobs, searchOrders, updateCustomCollection,
} from '../../lib/custom-collections.js';

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(authMiddleware);

function idOf(value: unknown): string {
  const id = String(value || '');
  if (!UUID.test(id)) throw new CustomCollectionError(404, 'Not found');
  return id;
}

/** The desk acts for a person and says who. */
function who(req: AuthRequest): string {
  const named = String(req.body?.actor || '').trim().slice(0, 120);
  return req.user?.id === '1' && named ? named : actorName(req.user);
}

const handle = (work: (req: AuthRequest, res: Response) => Promise<unknown>) => async (req: AuthRequest, res: Response) => {
  try {
    await work(req, res);
  } catch (error) {
    if (error instanceof CustomCollectionError) return res.status(error.status).json({ error: error.message });
    console.error('Custom collections:', error);
    res.status(500).json({ error: 'That did not work. Try again.' });
  }
};

router.get('/', handle(async (req, res) => {
  const status = ['booked', 'collected', 'cancelled'].includes(String(req.query.status)) ? String(req.query.status) : 'booked';
  res.json({ collections: await listCustomCollections({ status }) });
}));
router.get('/count', handle(async (_req, res) => res.json({ due: await dueCount() })));
router.get('/orders', handle(async (req, res) => res.json({ orders: await searchOrders(req.query.q) })));
router.post('/', handle(async (req, res) => res.status(201).json({ collection: await createCustomCollection(req.body || {}, who(req)) })));

router.get('/labels/:labelId', handle(async (req, res) => {
  const file = await labelPdf(idOf(req.params.labelId));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${file.filename.replace(/[^\x20-\x7e]|"/g, '_')}"`);
  res.send(file.pdf);
}));
router.put('/labels/:labelId/jobs', express.text({ type: 'text/plain', limit: '60mb' }), handle(async (req, res) => {
  let given: unknown = null;
  try { given = JSON.parse(String(req.body || '')); } catch { /* refused below */ }
  const upload = cleanLabelUpload(given);
  if (!upload) throw new CustomCollectionError(400, 'Those are not label print jobs');
  await saveLabelJobs(idOf(req.params.labelId), upload.jobs);
  res.json({ saved: upload.jobs.length });
}));
router.delete('/labels/:labelId', handle(async (req, res) => {
  await deleteLabel(idOf(req.params.labelId));
  res.json({ success: true });
}));

router.get('/:id', handle(async (req, res) => res.json({ collection: await getCustomCollection(idOf(req.params.id)) })));
router.patch('/:id', handle(async (req, res) => res.json({ collection: await updateCustomCollection(idOf(req.params.id), req.body || {}, who(req)) })));
router.post('/:id/collected', handle(async (req, res) => res.json({ collection: await markCollected(idOf(req.params.id), who(req), req.user?.id) })));
router.post('/:id/cancel', handle(async (req, res) => res.json({ collection: await cancelCustomCollection(idOf(req.params.id), who(req)) })));
router.get('/:id/jobs', handle(async (req, res) => res.json({ jobs: await labelJobs(idOf(req.params.id)) })));
router.post('/:id/labels', express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: MAX_LABEL_PDF_BYTES }), handle(async (req, res) => {
  if (!looksLikePdf(req.body)) throw new CustomCollectionError(400, 'Upload the label as a PDF');
  const id = idOf(req.params.id);
  const labelId = await addLabel(id, { filename: req.query.filename, pdf: req.body, by: actorName(req.user) });
  res.status(201).json({ labelId, collection: await getCustomCollection(id) });
}));

export default router;
