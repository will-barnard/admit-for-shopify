const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../config/database');
const { loginAttemptLimiter } = require('../middleware/rate-limit');

const SCANNER_ROLES = ['verifier', 'admin', 'superadmin'];

// Verifier login endpoint
router.post('/verifier-login', loginAttemptLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;

    // Door staff, plus admins and superadmins so the people running the event
    // can cover the door without a separate verifier account. The scan endpoint
    // (GET /api/verify/:uuid) already accepts any signed-in role.
    const result = await pool.query(
      'SELECT id, username, password, role FROM users WHERE username = $1 AND role = ANY($2)',
      [username, SCANNER_ROLES]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const user = result.rows[0];

    // Verify password
    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Generate JWT token
    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
      },
    });
  } catch (error) {
    console.error('Verifier login error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
