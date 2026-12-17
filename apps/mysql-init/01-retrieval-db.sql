CREATE DATABASE IF NOT EXISTS `prism_p1_retrieval_ci`
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
GRANT ALL PRIVILEGES ON `prism_p1_retrieval_ci`.* TO 'prism'@'%';

CREATE DATABASE IF NOT EXISTS `prism_p1_retrieval_upgrade`
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
GRANT ALL PRIVILEGES ON `prism_p1_retrieval_upgrade`.* TO 'prism'@'%';

FLUSH PRIVILEGES;
