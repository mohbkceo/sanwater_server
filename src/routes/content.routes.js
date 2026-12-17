const express = require("express");
const router = express.Router();
const upload = require("../config/imageCloudinaryConfig");
const imageHandler = require("../controllers/contents/imageController");
const hiringController = require("../controllers/contents/hiringController");
const applicationController = require('../controllers/contents/applicationController');
const { publicSubmissionLimiter } = require('../middlewares/rateLimit');
const contactController = require("../controllers/contents/contactController");
const { authSanWater, authorize } = require("../middlewares");
const { PERMISSIONS } = require("../config/permissions");
const { getPageContent, updatePageContent } = require("../controllers");

router.post(
  "/upload/image/v1",
  authSanWater,
  authorize([PERMISSIONS.CONTENT.MANAGE, PERMISSIONS.PRODUCTS.MANAGE]),
  upload.single("image"),
  imageHandler.uploadImage,
);
router.delete(
  "/destroy/image/v1",
  authSanWater,
  authorize([PERMISSIONS.CONTENT.MANAGE, PERMISSIONS.PRODUCTS.MANAGE]),
  imageHandler.destroyCloudinaryImage,
);

// Hiring routes
router.post(
  "/hiring",
  authSanWater,
  authorize(PERMISSIONS.HIRING.MANAGE),
  hiringController.createHiring,
);
router.get("/hiring", hiringController.getHiringList);
router.get('/hiring/admin', authSanWater, authorize(PERMISSIONS.HIRING.VIEW), hiringController.getHiringList);
router.get("/hiring/:id", hiringController.getHiringById);
router.post('/hiring/:id/applications', publicSubmissionLimiter, applicationController.submit);
router.get('/applications', authSanWater, authorize(PERMISSIONS.HIRING.VIEW), applicationController.list);
router.get('/applications/assignees', authSanWater, authorize(PERMISSIONS.HIRING.VIEW), applicationController.assignees);
router.get('/applications/:id', authSanWater, authorize(PERMISSIONS.HIRING.VIEW), applicationController.detail);
router.patch('/applications/:id', authSanWater, authorize(PERMISSIONS.HIRING.MANAGE), applicationController.update);
router.put(
  "/hiring/:id",
  authSanWater,
  authorize(PERMISSIONS.HIRING.MANAGE),
  hiringController.updateHiring,
);
router.delete(
  "/hiring/:id",
  authSanWater,
  authorize(PERMISSIONS.HIRING.MANAGE),
  hiringController.deleteHiring,
);

// Contact routes
router.post("/contact", contactController.submitContactForm);
router.get(
  "/contact/submissions",
  authSanWater,
  authorize(PERMISSIONS.SUBMISSIONS.VIEW),
  contactController.getSubmissions,
);
router.get('/contact/submissions/:id', authSanWater, authorize(PERMISSIONS.SUBMISSIONS.VIEW), contactController.getSubmission);
router.put(
  "/contact/submissions/:id",
  authSanWater,
  authorize(PERMISSIONS.SUBMISSIONS.MANAGE),
  contactController.updateSubmissionStatus,
);

router.delete(
  "/contact/submissions/:id",
  authSanWater,
  authorize(PERMISSIONS.SUBMISSIONS.MANAGE),
  contactController.deleteSubmission,
);

router.delete(
  "/contact/submissions",
  authSanWater,
  authorize(PERMISSIONS.SUBMISSIONS.MANAGE),
  contactController.deleteManySubmissions,
);

// Page content
router.get("/page_content/admin/website", authSanWater, authorize(PERMISSIONS.CONTENT.MANAGE), (req, res) => {
  req.contentAdmin = true;
  req.params.slug = "website";
  return getPageContent(req, res);
});
router.get("/page_content/:slug", getPageContent);
router.put(
  "/page_content/:slug",
  authSanWater,
  authorize(PERMISSIONS.CONTENT.MANAGE),
  updatePageContent,
);

// Orders used to live here (POST /content/order/place etc.) — replaced by
// the dedicated Quotation system, see routes/quotation.routes.js (mounted
// at /quotations in app.js). Confirmed 0 documents ever existed under the
// old Order model, so this is a clean cutover, not a migration.
module.exports = router;
