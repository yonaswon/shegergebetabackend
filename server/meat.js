const names = [
  "meat",
  "beef",
  "siga",
  "sga",
  "ox",
  "bere",
  "full bere",
  "full ox",
  "whole ox",
  "ስጋ",
  "ሥጋ",
  "በሬ",
  "ሙሉ በሬ",
  "የበሬ ስጋ",
];
function meatName(v) {
  return /(?:^|\s)(?:meat|beef|siga|sga|ox|bere|ስጋ|ሥጋ|በሬ|የበሬ)(?:\s|$)/i.test(
    String(v).replace(/[.,()\-\/]/g, " "),
  );
}
function meat(m) {
  return /^kg$/i.test(m.unit) && [m.name, ...(m.aliases || [])].some(meatName);
}
module.exports = { names, meat, meatName };
