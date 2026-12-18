-- Isolated invite-only beta and its local disaster-recovery rehearsal.
CREATE DATABASE IF NOT EXISTS `prism_p1_beta`
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
CREATE DATABASE IF NOT EXISTS `prism_p1_beta_restore`
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
GRANT ALL PRIVILEGES ON `prism_p1_beta`.* TO 'prism'@'%';
GRANT ALL PRIVILEGES ON `prism_p1_beta_restore`.* TO 'prism'@'%';
CREATE DATABASE IF NOT EXISTS `prism_p1_beta_evaluation`
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
CREATE DATABASE IF NOT EXISTS `prism_p1_beta_restore_evaluation`
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
GRANT ALL PRIVILEGES ON `prism_p1_beta_evaluation`.* TO 'prism'@'%';
GRANT ALL PRIVILEGES ON `prism_p1_beta_restore_evaluation`.* TO 'prism'@'%';
