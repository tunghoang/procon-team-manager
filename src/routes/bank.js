const { Router } = require("express");
const {
  bankStats,
  bulkDeleteBank,
  generateBank,
  getBankItem,
  importBank,
  reclassifyBank,
  listBank,
  removeBankItem,
  updateBankItem,
} = require("../controllers/bank");
const { requireAdmin } = require("../middleware/authenticate");

// Question bank: the organiser's tool, SUPERADMIN ONLY (like the engine's
// /game/generate it wraps). Boards are unpublished questions, so even reading
// the list is restricted.
const router = Router();
router.all("*", requireAdmin);

router.route("/").get(listBank);
router.route("/stats").get(bankStats);
router.route("/generate").post(generateBank);
router.route("/import").post(importBank);
router.route("/reclassify").post(reclassifyBank);
router.route("/bulk-delete").post(bulkDeleteBank);
router.route("/:id").get(getBankItem).put(updateBankItem).delete(removeBankItem);

module.exports = router;
