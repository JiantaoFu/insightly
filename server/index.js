import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import axios from 'axios';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import {
  searchApps,
  getAppDetails,
  getAppReviews,
  processAppStoreUrl,
  extractAppStoreId,
  extractCountryCode as extractAppStoreCountry
} from './appStoreScraper.js';
import {
  processGooglePlayUrl,
  fetchAppDetails as fetchGooglePlayDetails,
  extractGooglePlayId,
  extractCountryCode as extractGooglePlayCountry
} from './googlePlayScraper.js';
import { promptConfig } from './promptConfig.js';
import rateLimit from 'express-rate-limit';
import { LLM_PROVIDERS } from './llmProviders.js';
import { LRUCache } from 'lru-cache';
import { generateUrlHash } from './utils.js';
import { recordExpirationHours, isValidShareId, storageErrorInfo, classifyStorageError, decideAppReport, decideCompetitorReport } from './utils/reportLookup.js';
import { supabase } from './supabaseClient.js';
import { generateSitemap, initializeSitemap, getSitemapMeta } from './sitemap.js';
import { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } from '@google/generative-ai';
import { embeddingService } from './services/EmbeddingService.js'
import { findRagCitations } from './utils/searchMode.js'
import { registerSlimComparisonRoutes } from './utils/comparisonSlim.js'
import { registerSlimAppRoutes } from './utils/appSlim.js'
import { getPanelStatus, cooldownStatus, markRunStarted, clientIpFromRequest, startAiVisibilityJob, getAiVisibilityJob } from './services/aiVisibility.js';
import { GEO_APP_CACHE_DAYS, isFreshRecord, planAppRun, buildGeoRecord, loadGeoRecord, saveGeoRecord } from './services/appGeo.js';
import { availableFunctions, functionDeclarations } from './functions.js';
import { calculateCosineSimilarity } from './utils.js';
import JSZip from 'jszip';
import { rankSearchResults } from './utils/search.js';
import { SearchTrie } from './utils/SearchTrie.js';
import passport from 'passport';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import session from 'express-session';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import Stripe from 'stripe';

dotenv.config();

// Minimal Stripe initialization
const stripeSecretKey = process.env.NODE_ENV === 'production'
  ? process.env.STRIPE_SECRET_KEY
  : process.env.STRIPE_TEST_SECRET_KEY;

const stripe = stripeSecretKey
  ? new Stripe(stripeSecretKey, { apiVersion: '2023-10-16' })
  : null;

const backendUrl = process.env.NODE_ENV === 'production' ? process.env.API_BASE_URL : 'http://localhost:3000';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();

// Stripe webhook handler
// This needs to be before `express.json()` to access the raw body
app.post('/stripe-webhook', express.raw({type: 'application/json'}), async (req, res) => {
  if (!stripe) {
    return res.status(400).send('Stripe not configured.');
  }

  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.NODE_ENV === 'production'
    ? process.env.STRIPE_WEBHOOK_SECRET
    : process.env.STRIPE_TEST_WEBHOOK_SECRET;

  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error(`❌ Error message: ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Helper function to find user and manage subscription data in the database
  const manageSubscriptionChange = async (subscriptionId) => {
    try {
      const subscription = await stripe.subscriptions.retrieve(subscriptionId);
      const customerId = subscription.customer;

      const { data: user, error: userError } = await supabase
        .from('users')
        .select('id')
        .eq('stripe_customer_id', customerId)
        .single();

      if (userError || !user) {
        console.error(`Webhook Error: User not found for customer ID: ${customerId}`);
        return; // Stop processing if user not found
      }

      const subscriptionData = {
        user_id: user.id,
        stripe_customer_id: customerId,
        stripe_subscription_id: subscription.id,
        stripe_price_id: subscription.items.data[0].price.id,
        stripe_subscription_status: subscription.status,
        stripe_current_period_end: new Date(subscription.current_period_end * 1000),
      };

      // Handle scheduled cancellation
      if (subscription.cancel_at_period_end === true && subscription.status === 'active') {
        // Mark as scheduled for cancellation
        const { error: updateError } = await supabase
          .from('user_subscriptions')
          .update({
            stripe_subscription_status: 'scheduled_for_cancellation',
            stripe_current_period_end: new Date(subscription.current_period_end * 1000),
          })
          .eq('stripe_subscription_id', subscription.id);
        if (updateError) {
          console.error('Error updating scheduled_for_cancellation subscription:', updateError);
        } else {
          console.log(`✅ Subscription status updated to 'scheduled_for_cancellation' for user ${user.id}`);
        }
        // Keep credits until period ends
        await supabase.from('users').update({ dataset_credits: 999999 }).eq('id', user.id);
        console.log(`✅ User ${user.id} scheduled for cancellation, credits remain until period end.`);
      } else if (subscription.status === 'canceled' || subscription.status === 'incomplete_expired' || subscription.status === 'unpaid') {
        // Update the record to reflect canceled status
        const { error: updateError } = await supabase
          .from('user_subscriptions')
          .update({
            stripe_subscription_status: subscription.status,
            stripe_current_period_end: new Date(subscription.current_period_end * 1000),
          })
          .eq('stripe_subscription_id', subscription.id);
        if (updateError) {
          console.error('Error updating canceled subscription:', updateError);
        } else {
          console.log(`✅ Subscription status updated to '${subscription.status}' for user ${user.id}`);
        }
        // Reset credits
        await supabase.from('users').update({ dataset_credits: 0 }).eq('id', user.id);
        console.log(`✅ Reset credits for user ${user.id} due to subscription status: ${subscription.status}`);
      } else {
        // Upsert for active/trialing status
        const { error: upsertError } = await supabase
          .from('user_subscriptions')
          .upsert(subscriptionData, { onConflict: 'stripe_subscription_id' });
        if (upsertError) {
          console.error('Error upserting subscription data:', upsertError);
        } else {
          console.log(`✅ Subscription data upserted for user ${user.id}`);
        }
        // Update user credits based on subscription status
        if (subscription.status === 'active' || subscription.status === 'trialing') {
          const priceId = subscription.items.data[0].price.id;
          const proPriceId = process.env.STRIPE_PRO_PRICE_ID;
          const unlimitedPriceId = process.env.STRIPE_UNLIMITED_PRICE_ID;

          if (priceId === proPriceId) {
            // Pro Plan: Reset credits to 25
            await supabase.from('users').update({ dataset_credits: 25 }).eq('id', user.id);
            console.log(`✅ Set/reset Pro plan credits to 25 for user ${user.id}`);
          } else if (priceId === unlimitedPriceId) {
            // Unlimited Plan: Grant "unlimited" credits
            await supabase.from('users').update({ dataset_credits: 999999 }).eq('id', user.id);
            console.log(`✅ Granted 'unlimited' credits to user ${user.id}`);
          } else {
            console.warn(`🤷‍♀️ Unknown priceId ${priceId} for active subscription. No credits assigned.`);
          }
        } else {
          await supabase.from('users').update({ dataset_credits: 0 }).eq('id', user.id);
          console.log(`✅ Reset credits for user ${user.id} due to non-active subscription status: ${subscription.status}`);
        }
      }
    } catch (error) {
      console.error(`Error managing subscription change for ${subscriptionId}:`, error);
    }
  };

  // Handle the event
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      if (session.mode === 'subscription' && session.subscription) {
        console.log(`✅ Handling checkout.session.completed for subscription: ${session.subscription}`);
        await manageSubscriptionChange(session.subscription);
      }
      break;
    }
    case 'invoice.payment_succeeded': {
      const invoice = event.data.object;
      if (invoice.billing_reason === 'subscription_cycle' && invoice.subscription) {
        console.log(`✅ Handling invoice.payment_succeeded for subscription: ${invoice.subscription}`);
        await manageSubscriptionChange(invoice.subscription);
      }
      break;
    }
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const subscription = event.data.object;
      console.log(`[STRIPE WEBHOOK] Event: ${event.type}`);
      console.log(`[STRIPE WEBHOOK] Subscription object:`, JSON.stringify(subscription, null, 2));
      console.log(`✅ Handling subscription update/delete for: ${subscription.id}, status: ${subscription.status}`);
      await manageSubscriptionChange(subscription.id);
      break;
    }
    default:
      console.log(`🤷‍♀️ Unhandled event type ${event.type}`);
  }

  // Return a 200 response to acknowledge receipt of the event
  res.json({received: true});
});

const PORT = process.env.PORT || 3000;

// Enable trust proxy
app.set('trust proxy', 1);

// Get math challenge configuration from environment
const ENABLE_MATH_CHALLENGE = process.env.ENABLE_MATH_CHALLENGE === 'true';

// Get client origin from environment
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || 'http://localhost:5173';

// Add these constants near the top with other constants
const MAX_DB_QUERY_LIMIT = 50; // Maximum number of records per page
const DEFAULT_DB_QUERY_LIMIT = 10; // Default number of records per page

// Add near the top with other constants
const RAG_INITIAL_LIMIT = 30;
const RAG_SIMILARITY_THRESHOLD = parseFloat(process.env.SIMILARITY_THRESHOLD) || 0.75;

// Add after other const declarations
const searchCache = {
  'google-play': new SearchTrie(30), // 30 minutes TTL
  'app-store': new SearchTrie(30)
};

// Schedule cache cleanup every hour
setInterval(() => {
  Object.values(searchCache).forEach(trie => trie.cleanup());
}, 60 * 60 * 1000);

// Middleware
app.use(cors({
  origin: function(origin, callback) {
    // Allow requests with no origin (like mobile apps, curl, etc.)
    if (!origin) return callback(null, true);

    // Allow Chrome extensions
    if (origin.startsWith('chrome-extension://')) {
      return callback(null, true);
    }

    // Allow Firefox extensions
    if (origin.startsWith('moz-extension://')) {
      return callback(null, true);
    }

    if (origin.includes('github.com')) {
      return callback(null, true);
    }

    // Allow the specified client origin
    if (origin === CLIENT_ORIGIN) {
      return callback(null, true);
    }

    callback(new Error('Not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  credentials: true,
}));
app.use(express.json({
  limit: '50mb'
}));
app.use(express.urlencoded({
  limit: '50mb',
  extended: true
}));

const JWT_SECRET = process.env.JWT_SECRET || 'your_jwt_secret_key';

// Middleware to verify JWT token
const verifyToken = (req, res, next) => {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) {
    return res.status(403).json({ error: 'No token provided' });
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (error) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
};

// Configure rate limiter
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  message: 'Too many requests, please try again later.',
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
});

// Middleware to verify math challenge
const verifyMathChallenge = (req, res, next) => {
  // Skip verification if math challenge is disabled
  if (!ENABLE_MATH_CHALLENGE) {
    return next();
  }

  const challenge = req.headers['x-math-challenge'];

  if (!challenge) {
    console.warn('No math challenge provided', {
      path: req.path,
      method: req.method
    });
    return res.status(403).json({ error: 'No math challenge provided' });
  }

  try {
    // Validate math challenge format
    const challengeRegex = /^(\d+)([+\-*])(\d+)$/;
    const match = challenge.match(challengeRegex);

    if (!match) {
      console.warn('Invalid math challenge format', {
        challenge,
        path: req.path
      });
      return res.status(403).json({ error: 'Invalid math challenge' });
    }

    const [, a, operation, b] = match;
    const numA = parseInt(a, 10);
    const numB = parseInt(b, 10);

    // Verify challenge
    let expectedAnswer;
    switch (operation) {
      case '+':
        expectedAnswer = numA + numB;
        break;
      case '-':
        expectedAnswer = numA - numB;
        break;
      case '*':
        expectedAnswer = numA * numB;
        break;
      default:
        return res.status(403).json({ error: 'Invalid math operation' });
    }

    // Log successful verification
    console.log('Math challenge verified successfully', {
      challenge,
      path: req.path
    });

    next();
  } catch (error) {
    console.error('Math challenge verification failed', {
      error: error.message,
      stack: error.stack
    });
    res.status(500).json({ error: 'Math challenge verification failed' });
  }
};

// Apply rate limiter to all routes
app.use('/api', (req, res, next) => {
  const origin = req.headers.origin || '';
  const userAgent = req.headers['user-agent'] || '';

  // Check if request is from GitHub Actions
  if (origin.includes('github.com')) {
    console.log('Bypassing rate limit for GitHub Actions request');
    return next();
  }

  // Apply rate limiter for all other requests
  return apiLimiter(req, res, next);
});

// App Store Routes
app.get('/app-store/search', async (req, res) => {
  try {
    const { query, limit, country } = req.query;
    const results = await searchApps(query, { limit, country });
    res.json(results);
  } catch (error) {
    res.status(500).json({ error: 'Failed to search apps' });
  }
});

app.get('/app-store/app/:id', async (req, res) => {
  try {
    const appId = req.params.id;
    const details = await getAppDetails(appId);
    res.json(details);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch app details' });
  }
});

app.get('/app-store/reviews/:id', async (req, res) => {
  try {
    const appId = req.params.id;
    const { country } = req.query;
    const reviews = await getAppReviews(appId, country || 'us');
    res.json(reviews);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch app reviews' });
  }
});

// Google Play Routes
app.post('/google-play/process-url', async (req, res) => {
  try {
    const { url, maxReviews, months } = req.body;

    if (!url) {
      return res.status(400).json({ error: 'URL is required' });
    }

    // Pass options to processAppStoreUrl
    const options = {};
    if (maxReviews !== undefined) options.maxReviews = maxReviews;
    if (months !== undefined) options.months = months;

    const result = await processGooglePlayUrl(url, options);
    res.json(result);
  } catch (error) {
    console.error('Google Play URL processing error:', error);
    res.status(500).json({ error: error.message });
  }
});

// New route to process full App Store URL
app.post('/app-store/process-url', async (req, res) => {
  try {
    const { url, maxReviews, months } = req.body;

    if (!url) {
      return res.status(400).json({ error: 'URL is required' });
    }

    // Pass options to processAppStoreUrl
    const options = {};
    if (maxReviews !== undefined) options.maxReviews = maxReviews;
    if (months !== undefined) options.months = months;

    const result = await processAppStoreUrl(url, options);
    res.json(result);
  } catch (error) {
    console.error('Error processing App Store URL:', error);

    if (error.message === 'Invalid App Store URL') {
      return res.status(400).json({ error: 'Invalid App Store URL' });
    }

    res.status(500).json({ error: 'Failed to process App Store URL' });
  }
});

// New route to extract App Store ID from URL
app.post('/app-store/extract-id', async (req, res) => {
  try {
    const { url } = req.body;

    if (!url) {
      return res.status(400).json({ error: 'URL is required' });
    }

    const appId = extractAppStoreId(url);
    res.json({ appId });
  } catch (error) {
    console.error('Error extracting App Store ID:', error);

    if (error.message === 'Invalid App Store URL') {
      return res.status(400).json({ error: 'Invalid App Store URL' });
    }

    res.status(500).json({ error: 'Failed to extract App Store ID' });
  }
});

const ANALYSIS_CACHE_MAX_SIZE = 100;
const COMPARISON_CACHE_MAX_SIZE = 50;  // Separate cache for comparison reports

const analysisCache = new LRUCache({
  max: ANALYSIS_CACHE_MAX_SIZE,
  maxAge: 1000 * 60 * 60 * 24 * 90
});

const comparisonCache = new LRUCache({
  max: COMPARISON_CACHE_MAX_SIZE,
  maxAge: 1000 * 60 * 60 * 24 * 90
});

const RECORD_EXPIRATION_HOURS = recordExpirationHours();

// Function to check if cache entry is expired
const isRecordEntryExpired = (recordEntry) => {
  if (!recordEntry || !recordEntry.timestamp) {
    console.log('Record entry is missing or timestamp is undefined:', recordEntry);
    return true;
  }

  const currentTime = Date.now();
  const entryAge = currentTime - recordEntry.timestamp;
  const expirationMs = RECORD_EXPIRATION_HOURS * 60 * 60 * 1000;

  // console.log('Checking record expiration:', {
  //   currentTime,
  //   recordTimestamp: recordEntry.timestamp,
  //   entryAge,
  //   expirationMs,
  //   isExpired: entryAge > expirationMs
  // });

  return entryAge > expirationMs;
};

// Async function to save to Supabase
async function saveToSupabase(cacheEntry, url, hashUrl) {
  try {
    // Save metadata to database
    const { data, error } = await supabase
      .from('analysis_reports')
      .insert({
        app_title: cacheEntry.appDetails.title,
        description: cacheEntry.appDetails.description,
        developer: cacheEntry.appDetails.developer,
        app_url: url,
        hash_url: hashUrl,
        app_score: cacheEntry.appDetails.score,
        icon: cacheEntry.appDetails.icon,
        platform: cacheEntry.appDetails.platform,
        total_reviews: cacheEntry.reviewsSummary.totalReviews,
        average_rating: cacheEntry.reviewsSummary.averageRating,
        timestamp: cacheEntry.timestamp
      })
      .select();

    if (error) {
      console.error('Error saving to database:', error);
      return;
    }

    // Compress and save full report to storage
    try {
      const zip = new JSZip();
      zip.file('report.txt', JSON.stringify(cacheEntry));
      const compressedData = await zip.generateAsync({ type: "uint8array" });

      const folderStructure = `${hashUrl.slice(0, 2)}/${hashUrl.slice(2, 4)}/`;
      const fileName = `${folderStructure}${hashUrl}.zip`;

      const { error: storageError } = await supabase.storage
        .from('reports')
        .upload(fileName, compressedData, {
          contentType: 'application/zip',
          upsert: true // Overwrite if exists
        });

      if (storageError) {
        console.error('Error saving to storage:', storageError);
      } else {
        console.log(`✅ Saved report to storage: ${fileName}`);
      }
    } catch (storageError) {
      console.error('Error compressing/uploading report:', storageError);
    }
  } catch (dbError) {
    console.error('Database save error:', dbError);
  }
}

async function saveComparisonToSupabase(cacheEntry, hashUrl) {
 try {
   const { data, error } = await supabase
     .from('comparison_reports')
     .insert({
       urls: cacheEntry.urls,
       hash_url: hashUrl,
       competitors: cacheEntry.competitors,
       final_report: cacheEntry.finalReport,
       timestamp: cacheEntry.timestamp
     });

   if (error) {
     console.error('Error saving comparison to Supabase:', error);
   }
 } catch (dbError) {
   console.error('Database save error:', dbError);
 }
}

// Async function to remove expired entries from Supabase
async function removeExpiredEntriesFromSupabase() {
  try {
    const expirationThreshold = Date.now() - (RECORD_EXPIRATION_HOURS * 60 * 60 * 1000);

    const { data, error } = await supabase
      .from('analysis_reports')
      .delete()
      .lt('timestamp', expirationThreshold);

    if (error) {
      console.error('Error removing expired entries from Supabase:', error);
    } else {
      console.log(`Removed expired entries from Supabase`);
    }
  } catch (dbError) {
    console.error('Database cleanup error:', dbError);
  }
}

// Async function to remove a specific entry from Supabase by hashUrl
async function removeEntryFromSupabase(hashUrl) {
 try {
   // Remove from analysis_reports table
   const { error: analysisError } = await supabase
     .from('analysis_reports')
     .delete()
     .eq('hash_url', hashUrl);

   if (analysisError) {
     console.error(`Error removing entry with hash_url ${hashUrl} from analysis_reports:`, analysisError);
     return { success: false, message: `Error removing entry from analysis_reports: ${analysisError.message}` };
   } else {
     console.log(`Removed entry with hash_url ${hashUrl} from analysis_reports`);
   }

   // Remove from comparison_reports table
   const { error: comparisonError } = await supabase
     .from('comparison_reports')
     .delete()
     .eq('hash_url', hashUrl);

   if (comparisonError) {
     console.error(`Error removing entry with hash_url ${hashUrl} from comparison_reports:`, comparisonError);
     return { success: false, message: `Error removing entry from comparison_reports: ${comparisonError.message}` };
   } else {
     console.log(`Removed entry with hash_url ${hashUrl} from comparison_reports`);
   }

   return { success: true, message: `Entries with hash_url ${hashUrl} removed from both tables` };
 } catch (dbError) {
   console.error('Database deletion error:', dbError);
   return { success: false, message: `Database deletion error: ${dbError.message}` };
 }
}

// Modify the cache entry structure
const createCacheEntry = (url, hashUrl, finalReport, appData) => {
  const cacheEntry = {
    finalReport,
    timestamp: Date.now(),
    appDetails: {
      title: appData.details.title,
      description: appData.details.description,
      developer: appData.details.developer,
      url: url,
      score: appData.details.score,
      reviews: appData.reviews.reviews,
      icon: appData.details.icon,
      platform: appData.details.platform
    },
    reviewsSummary: {
      totalReviews: appData.reviews.total,
      averageRating: appData.reviews.averageRating,
      scoreDistribution: appData.reviews.scoreDistribution
    },
    getShareLink: () => `${process.env.CLIENT_ORIGIN}/shared-app-report/${hashUrl}`,
  };

  // Save to Supabase
  saveToSupabase(cacheEntry, url, hashUrl);

  return cacheEntry;
};

const createComparisonCacheEntry = (urls, cacheKey, competitors, finalReport) => {
  const cacheEntry = {
    competitors,
    finalReport,
    timestamp: Date.now(),
    urls,
    getShareLink: () => `${process.env.CLIENT_ORIGIN}/shared-competitor-report/${cacheKey}`,
  };

  // Save to Supabase
  saveComparisonToSupabase(cacheEntry, cacheKey);

  return cacheEntry;
};

// Helper function to check user access (credits or active subscription)
async function checkUserAccess(userId, userEmail) {
  // 1. Check for an active subscription first
  const { data: activeSubscriptions, error: subError } = await supabase
    .from('user_subscriptions')
    .select('id, stripe_subscription_status, stripe_subscription_id')
    .eq('user_id', userId) // Check for active, trialing, or scheduled for cancellation
    .in('stripe_subscription_status', ['active', 'trialing']);

  if (subError && subError.code !== 'PGRST116') {
    console.error(`[ACCESS] Error checking subscription for user ${userId}:`, subError);
    return { authorized: false, status: 500, message: 'Error checking subscription status.' };
  }

  if (activeSubscriptions && activeSubscriptions.length > 0) {
    // An active subscription exists, but we still need to check credits for metered plans (like Pro)
    // The check for one-time credits below will now also handle subscription credits.
    console.log(`[ACCESS] User ${userEmail} has an active subscription. Proceeding to credit check.`);
  }

  // 2. If no active subscription, check for and decrement one-time credits
  console.log(`[ACCESS] No active subscription for ${userEmail}. Checking credits.`);
  const { data: decremented, error: decError } = await supabase.rpc('decrement_user_credit_by_id', { p_user_id: userId });

  if (decError) {
    console.error(`[ACCESS] decrement_user_credit_by_id error for ${userId}:`, decError);
    return { authorized: false, status: 500, message: 'Failed to check credits.' };
  }

  if (!decremented) {
    console.warn(`[ACCESS] Insufficient credits for ${userEmail}.`);
    return { authorized: false, status: 402, message: 'Insufficient credits. Please purchase a Starter Pack or subscribe.' };
  }

  console.log(`[ACCESS] Credit decremented for ${userEmail}. Access granted.`);
  return { authorized: true };
}

app.post('/api/analyze',
  ENABLE_MATH_CHALLENGE ? verifyMathChallenge : (req, res, next) => next(),
  verifyToken, // Ensure user is authenticated for credit logic
  async (req, res) => {

  const { url, customPrompt, force = false } = req.body;
  const hashUrl = generateUrlHash(url);

  // Check if report is in cache
  const cachedReport = analysisCache.get(hashUrl);

  // First check in-memory cache
  if (!force && cachedReport && !isRecordEntryExpired(cachedReport)) {
    console.log('Report found in cache:', url);

    // Send cache metadata first so frontend can show staleness warning
    const reviewCount = cachedReport.appDetails?.reviews?.length || 0;
    res.write(JSON.stringify({
      cacheMeta: {
        cached: true,
        generatedAt: cachedReport.timestamp,
        reviewCountAtGeneration: reviewCount
      }
    }) + '\n');

    // If cached, stream the report
    const chunks = cachedReport.finalReport.match(/[^\n]*\n?/g).filter(chunk => chunk !== '');
    chunks.forEach((chunk, index) => {
      res.write(JSON.stringify({ report: chunk }) + '\n');

      if (index === chunks.length - 1) {
        res.end();
      }
    });
    return;
  } else if (cachedReport) {
    // If cache entry is expired or force refresh, remove it
    console.log('Cache entry expired or force refresh for:', url);
    analysisCache.delete(hashUrl);
    await removeEntryFromSupabase(hashUrl);
  }

  // Check if user has access (active subscription or credits)
  const access = await checkUserAccess(req.user.id, req.user.email);
  if (!access.authorized) {
    return res.status(access.status).json({ message: access.message });
  }

  // If not in memory cache, check database
  if (!force) {
    try {
      const { data, error } = await supabase
        .from('analysis_reports')
        .select('hash_url, timestamp')
        .eq('hash_url', hashUrl)
        .single();

      if (!error && data && !isRecordEntryExpired({ timestamp: data.timestamp })) {
        console.log('Report found in database:', url);

        // Reconstruct cache entry from database
        const fullReport = await getReportFromStorage(hashUrl);
        const dbCacheEntry = {
          ...fullReport,
          getShareLink: () => `${process.env.CLIENT_ORIGIN}/shared-app-report/${hashUrl}`
        };

        // Add to memory cache
        analysisCache.set(hashUrl, dbCacheEntry);

        // Stream the report
        const chunks = fullReport.finalReport.match(/[^\n]*\n?/g).filter(chunk => chunk !== '');
        chunks.forEach((chunk, index) => {
          res.write(JSON.stringify({ report: chunk }) + '\n');
          if (index === chunks.length - 1) {
            res.end();
          }
        });
        return;
      }
    } catch (dbError) {
      console.error('Error checking database:', dbError);
    }
  }

  try {
    // console.log('Full request body:', JSON.stringify(req.body, null, 2));

    const { provider, model, appData } = req.body;

    // Set headers for streaming
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Transfer-Encoding', 'chunked');

    console.log('Received parameters:', { url, model, provider });
    const selectedProvider = LLM_PROVIDERS[provider || process.env.LLM_PROVIDER || 'ollama'];
    console.log('Selected provider:', selectedProvider ? 'Found' : 'Not found');
    if (!selectedProvider) {
      console.error('Invalid provider:', provider);
      return res.status(400).json({
        error: 'Invalid LLM provider',
        availableProviders: Object.keys(LLM_PROVIDERS)
      });
    }

    // Prepare prompt based on whether app data is provided
    let prompt = `You are an expert app review analyzer. Analyze the app at the following URL: ${url}. App information provided below:`;

    if (appData && appData.reviews && appData.reviews.reviews) {
      // If App Store reviews are provided, include them in the prompt
      const reviewsText = appData.reviews.reviews
        .map(review => `Review (Score: ${review.score}): ${review.text}`)
        .join('\n');

      prompt += `\n\nApp Details:
- Title: ${appData.details.title}
- Description: ${appData.details.description}
- Developer: ${appData.details.developer}

Reviews Summary:
- Total Reviews: ${appData.reviews.total}
- Score Distribution: ${JSON.stringify(appData.reviews.scoreDistribution)} (Interpret this as the breakdown percentages for each star rating, e.g., percentage of 5-star, 4-star, etc.)

Detailed Reviews:
${reviewsText}

${customPrompt || promptConfig.appReviewAnalysis}

${promptConfig.format}
`;
    } else {
      // Fallback to existing logic if no app data
      prompt += '\n\nPlease analyze this URL and provide insights.';
    }

    // console.log('Prompt:', prompt);
    // console.log('Prompt length:', prompt.length);

    let finalReport = '';
    try {
      await selectedProvider.streamResponse(
        model,
        prompt,
        (chunk) => {
          // Accumulate the report for caching
          finalReport += chunk;

          // Stream the response
          res.write(JSON.stringify({ report: chunk }) + '\n');
        }
      );

      // console.log('Final report:', finalReport);

      // Store in cache with comprehensive metadata
      const cacheEntry = createCacheEntry(url, hashUrl, finalReport, appData);
      analysisCache.set(hashUrl, cacheEntry);

      // Directly end the response after streaming is complete
      trackGeneration('analyze', true);
      res.end();
    } catch (generateError) {
      console.error('Generate Response Error:', {
        message: generateError.message,
        stack: generateError.stack,
        responseData: generateError.response ? generateError.response.data : 'No response data'
      });
      trackGeneration('analyze', false, generateError.message);

      if (!res.headersSent) {
        res.status(500).json({
          error: 'Failed to generate response',
          details: generateError.message,
          providerDetails: {
            url: selectedProvider.url,
            model: model || selectedProvider.defaultModel
          }
        });
      }
      res.end();
    }
  } catch (error) {
    console.error('Unexpected Error in /api/analyze:', {
      message: error.message,
      stack: error.stack
    });

    if (!res.headersSent) {
      res.status(500).json({
        error: 'Unexpected error analyzing reviews',
        details: error.message
      });
    }
    res.end();
  }
});

app.post('/api/compare-competitors',
  ENABLE_MATH_CHALLENGE ? verifyMathChallenge : (req, res, next) => next(),
  verifyToken,
  async (req, res) => {

  try {
    const { competitors, provider, model, customComparisonPrompt, force = false, yourApp = null } = req.body;

    // Generate a cache key based on sorted URLs (+ yourApp so personalized reports don't collide)
    const sortedUrls = competitors.map(c => c.url).sort();
    const yourAppKey = yourApp && (yourApp.name || yourApp.description)
      ? `|yourapp:${yourApp.name || ''}:${(yourApp.description || '').slice(0, 100)}`
      : '';
    const cacheKey = createComparisonCacheKey(sortedUrls.concat(yourAppKey ? [yourAppKey] : []));

    // Check if report is in cache
    const cachedReport = comparisonCache.get(cacheKey);
    if (!force && cachedReport) {
      console.log('Returning cached comparison report');
      return res.json({ report: cachedReport.finalReport });
    } else if (cachedReport) {
      // If cache entry is expired or force refresh, remove it
      console.log('Cache entry expired or force refresh for:', sortedUrls);
      comparisonCache.delete(cacheKey);
      await removeEntryFromSupabase(cacheKey);
    }

    // Set headers for streaming
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Transfer-Encoding', 'chunked');

    const selectedProvider = LLM_PROVIDERS[provider || process.env.LLM_PROVIDER || 'ollama'];
    console.log('Selected provider:', selectedProvider ? 'Found' : 'Not found');
    if (!selectedProvider) {
      console.error('Invalid provider:', provider);
      return res.status(400).json({
        error: 'Invalid LLM provider',
        availableProviders: Object.keys(LLM_PROVIDERS)
      });
    }

    // Validate input
    if (!competitors || !Array.isArray(competitors) || competitors.length < 2) {
      res.status(400).json({ error: 'At least two competitors are required' });
      return;
    }

    // Validate each competitor has required fields
    const validCompetitors = competitors.filter(comp =>
      comp.name && comp.url && comp.platform && comp.description
    );

    if (validCompetitors.length < 2) {
      res.status(400).json({
        error: 'Insufficient valid competitor data',
        details: 'Each competitor must have name, url, platform, and description'
      });
      return;
    }

    // Check if user has access (active subscription or credits)
    const access = await checkUserAccess(req.user.id, req.user.email);
    if (!access.authorized) {
      return res.status(access.status).json({ message: access.message });
    }

    // Prepare the comparison prompt with reviews
    const competitorDetails = validCompetitors.map(comp => {
      // Extract top positive and negative reviews
      const positiveReviews = comp.appData?.reviews?.reviews
        ?.filter(review => review.score >= 4)
        ?.map(review => `"${review.text}"`) || [];

      const negativeReviews = comp.appData?.reviews?.reviews
        ?.filter(review => review.score <= 2)
        ?.map(review => `"${review.text}"`) || [];

      return `
App Name: ${comp.name}
Platform: ${comp.platform}
Developer: ${comp.developer || 'N/A'}
Description: ${comp.description}

Positive Reviews:
${positiveReviews.length > 0 ? positiveReviews.join('\n') : 'No notable positive reviews'}

Negative Reviews:
${negativeReviews.length > 0 ? negativeReviews.join('\n') : 'No notable negative reviews'}

Average Rating: ${comp.appData?.reviews?.averageRating || 'N/A'}
Total Reviews: ${comp.appData?.reviews?.totalReviews || 0}
`;
    }).join('\n\n');

    const comparisonPrompt = `
${customComparisonPrompt || promptConfig.appComparison}

${promptConfig.format}

${yourApp && (yourApp.name || yourApp.description) ? `
## Your App (for personalized positioning advice in Section 6)
App Name: ${yourApp.name || 'N/A'}
Description: ${yourApp.description || 'N/A'}
Key Features: ${yourApp.features || 'N/A'}
` : ''}

Perform a comprehensive comparative analysis of the following competitor apps:

\`\`\`
${competitorDetails}
\`\`\`
`;

    // console.log(comparisonPrompt);

    let finalReport = '';
    try {
      await selectedProvider.streamResponse(
        model,
        comparisonPrompt,
        (chunk) => {
          // Accumulate the report for caching
          finalReport += chunk;

          // Stream the response
          res.write(JSON.stringify({ report: chunk }) + '\n');
        }
      );

      // console.log('Final report:', finalReport);

      // Cache the comparison report
      const cacheEntry = createComparisonCacheEntry(sortedUrls, cacheKey, validCompetitors, finalReport);
      comparisonCache.set(cacheKey, cacheEntry);

      // Directly end the response after streaming is complete
      trackGeneration('compare', true);
      res.end();
    } catch (generateError) {
      console.error('Generate Response Error:', {
        message: generateError.message,
        stack: generateError.stack,
        responseData: generateError.response ? generateError.response.data : 'No response data'
      });
      trackGeneration('compare', false, generateError.message);

      if (!res.headersSent) {
        res.status(500).json({
          error: 'Failed to generate response',
          details: generateError.message,
          providerDetails: {
            url: selectedProvider.url,
            model: model
          }
        });
      }
      res.end();
    }

  } catch (error) {
    console.error('Competitor comparison error:', error);

    // Ensure headers haven't been sent
    if (!res.headersSent) {
      res.status(500).json({
        error: 'Internal server error during competitor comparison',
        details: error.message,
        stack: error.stack
      });
    }
  }
});

// Utility function to create a consistent cache key
function createComparisonCacheKey(urls) {
  // Create a deterministic key based on sorted URLs
  const urlsString = urls.join('|');
  return generateUrlHash(urlsString);
}

// Update existing routes that fetch cached reports
app.get('/api/check-cache', (req, res) => {
 const { urlHash } = req.query;
 let cachedReport = analysisCache.get(urlHash);

 if (cachedReport) {
   res.json({
     cached: true,
     finalReport: cachedReport.finalReport,
     appDetails: cachedReport.appDetails,
     reviewsSummary: cachedReport.reviewsSummary,
     timestamp: cachedReport.timestamp
   });
 } else {
   cachedReport = comparisonCache.get(urlHash);
   if (cachedReport) {
     res.json({
       cached: true,
       finalReport: cachedReport.finalReport,
       competitors: cachedReport.competitors,
       timestamp: cachedReport.timestamp
     });
   } else {
     res.json({ cached: false });
   }
 }
});

// Update the cached analyses endpoint to return more comprehensive data
app.get('/api/cached-analyses', (req, res) => {
  try {
    // Explicitly clear any existing headers
    res.removeHeader('Content-Type');

    const cachedResults = Array.from(analysisCache.entries())
      .sort((a, b) => b[1].timestamp - a[1].timestamp)
      .map(([hashUrl, entry]) => {
        // Ensure all fields are defined and sanitized
        return {
          shareLink: entry.getShareLink(),
          appDetails: entry.appDetails,
          reviewsSummary: entry.reviewsSummary,
          analysisDate: new Date(entry.timestamp || Date.now()).toLocaleString(),
        };
      });

    // Explicitly set JSON content type
    res.contentType('application/json');

    // console.log('Sending cached results:', cachedResults);

    // Send JSON response
    res.json(cachedResults);
  } catch (error) {
    console.error('Error retrieving cached analyses:', error);
    res.status(500)
       .contentType('application/json')
       .json({
         error: 'Failed to retrieve cached analyses',
         details: error.message
       });
  }
});

// New endpoint for database queries with pagination
// Helper function for traditional search
async function performTraditionalSearch(search, sortBy, sortOrder, offset, limit) {
  const { data, count, error } = await supabase.from('analysis_reports')
    .select('*', { count: 'exact' })
    .or(`app_title.ilike.%${search}%,developer.ilike.%${search}%`)
    .order(sortBy, { ascending: sortOrder === 'asc' })
    .range(offset, offset + limit - 1);

  if (error) throw error;

  // Apply BM25 ranking only for traditional search
  const rankedData = rankSearchResults(data, search);
  return { data: rankedData, count, error };
}

app.get('/api/db-analyses', async (req, res) => {
  try {
    const { page = 1, limit = DEFAULT_DB_QUERY_LIMIT, sortBy = 'timestamp', sortOrder = 'desc', search = '', searchMode } = req.query;
    const safeLimit = Math.min(parseInt(limit), MAX_DB_QUERY_LIMIT);
    const offset = (page - 1) * safeLimit;

    // Validate sort parameters
    const validSortFields = ['timestamp', 'app_title', 'developer', 'app_score', 'total_reviews'];
    const validSortOrders = ['asc', 'desc'];

    const finalSortBy = validSortFields.includes(sortBy) ? sortBy : 'timestamp';
    const finalSortOrder = validSortOrders.includes(sortOrder) ? sortOrder : 'desc';

    let processedData;
    let count;

    if (search) {
      // searchMode=text is a server-side guarantee that no embedding is computed
      // (used by the MCP server); without it behaviour is unchanged.
      const ragCitations = await findRagCitations({ search, searchMode, ragSearch: performRagSearch });
      if (ragCitations !== null) {
        // Use RAG search first
        const citations = ragCitations;

        if (citations && citations.length > 0) {
          // Get hashUrls from citations
          const hashUrls = citations.map(citation => citation.shareLink.split('/').pop());

          // Get total count first
          const { count: totalCount } = await supabase
            .from('analysis_reports')
            .select('id', { count: 'exact' })
            .in('hash_url', hashUrls);

          // Then fetch paginated data
          const { data, error } = await supabase
            .from('analysis_reports')
            .select('*')
            .in('hash_url', hashUrls)
            .range(offset, offset + safeLimit - 1);

          if (error) throw error;

          // Use semantic scores directly - no need for BM25
          processedData = data.map(item => {
            const citation = citations.find(c => c.shareLink.includes(item.hash_url));
            return {
              ...item,
              searchScore: citation ? citation.descriptionSimilarity : 0
            };
          }).sort((a, b) => b.searchScore - a.searchScore);

          count = totalCount;
        } else {
          // Fallback to traditional search if no RAG results
          const { data, count: totalCount } = await performTraditionalSearch(search, finalSortBy, finalSortOrder, offset, safeLimit);
          processedData = data;
          count = totalCount;
        }
      } else {
        // Use traditional search only
        const { data, count: totalCount } = await performTraditionalSearch(search, finalSortBy, finalSortOrder, offset, safeLimit);
        processedData = data;
        count = totalCount;
      }
    } else {
      // No search term, use normal sorting with pagination
      const { data, error, count: totalCount } = await supabase
        .from('analysis_reports')
        .select('*', { count: 'exact' })
        .order(finalSortBy, { ascending: finalSortOrder === 'asc' })
        .range(offset, offset + safeLimit - 1);

      if (error) throw error;
      processedData = data;
      count = totalCount;
    }

    const results = await Promise.all(processedData.map(async entry => {
      try {
        const fullReport = await getReportFromStorage(entry.hash_url);
        return {
          shareLink: `${process.env.CLIENT_ORIGIN}/shared-app-report/${entry.hash_url}`,
          appDetails: fullReport.appDetails,
          reviewsSummary: fullReport.reviewsSummary,
          analysisDate: new Date(entry.timestamp).toLocaleString(),
          metadata: {
            hashUrl: entry.hash_url,
            appUrl: entry.app_url,
            platform: entry.platform
          },
          ...(search && { searchScore: entry.searchScore })
        };
      } catch (error) {
        if (error.message === 'Report file not found in storage') return null;
        console.error(`Error fetching report for ${entry.hash_url}:`, error);
        return null;
      }
    }));

    const validResults = results.filter(result => result !== null);

    res.json({
      results: validResults,
      pagination: {
        total: count,
        page: parseInt(page),
        limit: safeLimit,
        totalPages: Math.ceil(count / safeLimit),
        hasMore: offset + safeLimit < count
      },
      sorting: {
        sortBy: finalSortBy,
        sortOrder: finalSortOrder
      },
      search: search || null
    });
  } catch (error) {
    console.error('Error retrieving analyses from database:', error);
    res.status(500).json({
      error: 'Failed to retrieve analyses from database',
      details: error.message
    });
  }
});

app.get('/api/cached-comparisons', (req, res) => {
 try {
   // Explicitly clear any existing headers
   res.removeHeader('Content-Type');

   const cachedResults = Array.from(comparisonCache.entries())
     .sort((a, b) => b[1].timestamp - a[1].timestamp)
     .map(([hashUrl, entry]) => {
       // Ensure all fields are defined and sanitized
       return {
         shareLink: entry.getShareLink(),
         competitors: entry.competitors,
         comparisonDate: new Date(entry.timestamp || Date.now()).toLocaleString(),
       };
     });

   // Explicitly set JSON content type
   res.contentType('application/json');

   // console.log('Sending cached comparison results:', cachedResults);

   // Send JSON response
   res.json(cachedResults);
 } catch (error) {
   console.error('Error retrieving cached comparisons:', error);
   res.status(500)
      .contentType('application/json')
      .json({
        error: 'Failed to retrieve cached comparisons',
        details: error.message
      });
 }
});

// New endpoint for database queries of comparison reports with pagination
app.get('/api/db-comparisons', async (req, res) => {
  try {
    const { page = 1, limit = DEFAULT_DB_QUERY_LIMIT, sortBy = 'timestamp', sortOrder = 'desc' } = req.query;
    const safeLimit = Math.min(parseInt(limit), MAX_DB_QUERY_LIMIT);
    const offset = (page - 1) * safeLimit;

    // Validate sort parameters
    const validSortFields = ['timestamp', 'hash_url'];
    const validSortOrders = ['asc', 'desc'];

    const finalSortBy = validSortFields.includes(sortBy) ? sortBy : 'timestamp';
    const finalSortOrder = validSortOrders.includes(sortOrder) ? sortOrder : 'desc';

    // Fetch from database with pagination and sorting
    const { data, error, count } = await supabase
      .from('comparison_reports')
      .select('*', { count: 'exact' })
      .order(finalSortBy, { ascending: finalSortOrder === 'asc' })
      .range(offset, offset + safeLimit - 1);

    if (error) throw error;

    const results = data.map(entry => ({
      shareLink: `${process.env.CLIENT_ORIGIN}/shared-competitor-report/${entry.hash_url}`,
      competitors: entry.competitors,
      urls: entry.urls,
      comparisonDate: new Date(entry.timestamp).toLocaleString(),
      metadata: {
        hashUrl: entry.hash_url,
        timestamp: entry.timestamp
      }
    }));

    res.json({
      results,
      pagination: {
        total: count,
        page: parseInt(page),
        limit: safeLimit,
        totalPages: Math.ceil(count / safeLimit),
        hasMore: offset + safeLimit < count
      },
      sorting: {
        sortBy: finalSortBy,
        sortOrder: finalSortOrder
      }
    });
  } catch (error) {
    console.error('Error retrieving comparisons from database:', error);
    res.status(500).json({
      error: 'Failed to retrieve comparisons from database',
      details: error.message
    });
  }
});

// Slim, derived-only comparison endpoints (no raw reviews / appData) for the MCP server.
registerSlimComparisonRoutes(app, {
  supabase,
  comparisonCache,
  expirationMs: RECORD_EXPIRATION_HOURS * 60 * 60 * 1000,
});

// Slim, derived-only app search (DB columns only, always plain-text, no storage reads) for the MCP server.
registerSlimAppRoutes(app, { supabase });

// Add after existing routes
app.get('/api/share-app-report', async (req, res) => {
    const { url } = req.query;

    if (!url) {
        return res.status(400).json({ error: 'URL is required' });
    }

    const hashUrl = generateUrlHash(url);
    const cachedReport = analysisCache.get(hashUrl);

    if (cachedReport && !isRecordEntryExpired(cachedReport)) {
        return res.json({
            shareLink: cachedReport.getShareLink(),
            expiresAt: Date.now() + analysisCache.maxAge
        });
    }

    try {
        // Check database for metadata
        const { data, error } = await supabase
            .from('analysis_reports')
            .select('hash_url, timestamp')
            .eq('hash_url', hashUrl)
            .single();

        if (error || !data || isRecordEntryExpired({ timestamp: data.timestamp })) {
            return res.status(404).json({
                error: 'Report not found or expired. Please re-run the analysis.',
                shouldReanalyze: true
            });
        }

        // Get full report from storage
        const fullReport = await getReportFromStorage(hashUrl);
        const cacheEntry = {
            ...fullReport,
            getShareLink: () => `${process.env.CLIENT_ORIGIN}/shared-app-report/${hashUrl}`
        };

        // Add to memory cache
        analysisCache.set(hashUrl, cacheEntry);

        return res.json({
            shareLink: cacheEntry.getShareLink(),
            expiresAt: Date.now() + analysisCache.maxAge
        });
    } catch (error) {
        console.error('Error processing share request:', error);
        return res.status(500).json({ error: 'Failed to process share request' });
    }
});

app.get('/api/shared-app-report', async (req, res) => {
  const { shareId } = req.query;

  if (!shareId) {
    return res.status(400).json({ error: 'Share ID is required' });
  }

  const cachedReport = analysisCache.get(shareId);

  if (cachedReport && !isRecordEntryExpired(cachedReport)) {
    return res.json({
      appDetails: cachedReport.appDetails,
      report: cachedReport.finalReport
    });
  }

  // Share IDs are md5 hashes: anything else can never exist.
  if (!isValidShareId(shareId)) {
    return res.status(404).json({ error: 'Report not found', code: 'not_found', shouldReanalyze: true });
  }

  // Responses carry a machine-readable `code` (see server/utils/reportLookup.js):
  // 404 not_found / 410 expired are definitive, 503 unavailable is transient.
  let fullReport = null;
  let storage = 'ok';
  try {
    fullReport = await getReportFromStorage(shareId);
  } catch (error) {
    storage = error?.message === 'FILE_NOT_FOUND' ? 'not_found' : 'error';
    console.error('Error fetching shared report from storage:', shareId, error?.message || error);
  }

  let row = 'error';
  let timestamp;
  try {
    const { data: metadata, error: dbError } = await supabase
        .from('analysis_reports')
        .select('timestamp')
        .eq('hash_url', shareId)
        .maybeSingle();
    if (dbError) {
      console.error('Error fetching shared report metadata:', shareId, dbError);
    } else {
      row = metadata ? 'present' : 'absent';
      timestamp = metadata?.timestamp;
    }
  } catch (dbError) {
    console.error('Error fetching shared report metadata:', shareId, dbError);
  }

  const decision = decideAppReport({
    storage, row, timestamp,
    now: Date.now(),
    expirationMs: RECORD_EXPIRATION_HOURS * 60 * 60 * 1000
  });

  if (decision.serve) {
    return res.json({
        appDetails: fullReport.appDetails,
        report: fullReport.finalReport
    });
  }
  if (decision.status === 503) res.set('Retry-After', '60');
  return res.status(decision.status).json(decision.body);
});

app.get('/api/share-competitor-report', (req, res) => {
  const { urls } = req.query;

  if (!urls) {
    return res.status(400).json({ error: 'URLs are required' });
  }

  // Sort and parse URLs
  const sortedUrls = JSON.parse(urls).sort();
  const cacheKey = createComparisonCacheKey(sortedUrls);

  const cachedReport = comparisonCache.get(cacheKey);

  if (!cachedReport) {
    return res.status(404).json({
      error: 'Report not found. Please re-run the comparison.',
      shouldReanalyze: true
    });
  }

  res.json({
    shareLink: cachedReport.getShareLink(),
    expiresAt: Date.now() + comparisonCache.maxAge
  });
});

app.get('/api/shared-competitor-report', async (req, res) => {
  const { shareId } = req.query;

  if (!shareId) {
    return res.status(400).json({ error: 'Share ID is required' });
  }

  const sharedReportEntry = comparisonCache.get(shareId);
  if (sharedReportEntry) {
    // Return the entire report directly
    return res.json({ report: sharedReportEntry.finalReport });
  }

  if (!isValidShareId(shareId)) {
    return res.status(404).json({ error: 'Report not found. Please re-run the comparison.', code: 'not_found', shouldReanalyze: true });
  }

  // Cache miss: the in-memory LRU only holds the newest COMPARISON_CACHE_MAX_SIZE
  // reports (loaded at startup), so a miss alone does not mean "gone". Check the DB.
  let row = 'error';
  let entry = null;
  try {
    const { data, error } = await supabase
      .from('comparison_reports')
      .select('*')
      .eq('hash_url', shareId)
      .maybeSingle();
    if (error) {
      console.error('Error fetching shared competitor report:', shareId, error);
    } else {
      row = data ? 'present' : 'absent';
      entry = data;
    }
  } catch (dbError) {
    console.error('Error fetching shared competitor report:', shareId, dbError);
  }

  const decision = decideCompetitorReport({
    row,
    timestamp: entry?.timestamp,
    now: Date.now(),
    expirationMs: RECORD_EXPIRATION_HOURS * 60 * 60 * 1000
  });

  if (decision.serve) {
    try {
      comparisonCache.set(shareId, {
        competitors: typeof entry.competitors === 'string' ? JSON.parse(entry.competitors) : entry.competitors,
        finalReport: entry.final_report,
        timestamp: entry.timestamp,
        urls: entry.urls,
        getShareLink: () => `${process.env.CLIENT_ORIGIN}/shared-competitor-report/${shareId}`
      });
    } catch (cacheError) {
      console.warn('Could not cache competitor report:', shareId, cacheError?.message);
    }
    return res.json({ report: entry.final_report });
  }
  if (decision.status === 503) res.set('Retry-After', '60');
  return res.status(decision.status).json(decision.body);
});

// Add new endpoint to check if a report already exists
app.get('/api/check-existing-report', async (req, res) => {
  try {
    const { urlHash } = req.query;

    if (!urlHash) {
      return res.status(400).json({ error: 'URL hash is required' });
    }

    // First check the in-memory cache
    const cachedReport = analysisCache.get(urlHash);
    if (cachedReport && !isRecordEntryExpired(cachedReport)) {
      return res.json({
        exists: true,
        source: 'cache',
        report: {
          appDetails: cachedReport.appDetails,
          reviewsSummary: cachedReport.reviewsSummary,
          timestamp: cachedReport.timestamp
        }
      });
    }

    // If not in cache, check the database
    const { data, error } = await supabase
      .from('analysis_reports')
      .select('hash_url, timestamp')
      .eq('hash_url', urlHash)
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        // PGRST116 is the error code for "no rows returned"
        return res.json({ exists: false });
      }
      throw error;
    }

    // If we found a record in the database
    if (data) {
      // Check if the record is expired
      if (isRecordEntryExpired({ timestamp: data.timestamp })) {
        return res.json({
          exists: false,
          reason: 'expired',
          timestamp: data.timestamp
        });
      }

      try {
        // Get full report from storage
        const fullReport = await getReportFromStorage(urlHash);
        const cacheEntry = {
          ...fullReport,
          getShareLink: () => `${process.env.CLIENT_ORIGIN}/shared-app-report/${urlHash}`
        };

        // Add to cache for future requests
        analysisCache.set(urlHash, cacheEntry);

        return res.json({
          exists: true,
          source: 'database',
          report: {
            appDetails: fullReport.appDetails,
            reviewsSummary: fullReport.reviewsSummary,
            timestamp: data.timestamp
          }
        });
      } catch (storageError) {
        console.error('Error fetching report from storage:', storageError);
        return res.json({ exists: false, reason: 'storage_error' });
      }
    }

    // If we get here, no record was found
    return res.json({ exists: false });
  } catch (error) {
    console.error('Error checking existing report:', error);
    res.status(500).json({
      error: 'Failed to check existing report',
      details: error.message
    });
  }
});

// ---- Free anonymous app lookup (Phase 2 MVP) ----
// Lets visitors check whether we already have a free report for an app,
// without logging in. No verifyToken on purpose.
// In-memory per-IP daily rate limit: 20 lookups / IP / day.
// ('trust proxy' is enabled above, so req.ip is the real client IP on Render.)
const quickLookupBuckets = new Map();
const QUICK_LOOKUP_DAILY_LIMIT = 20;

// Extract a stable app identifier from a store URL.
// App Store -> numeric id (/id123456); Google Play -> package name (?id=com.foo).
// Returns { platform, appId } or { error }.
function extractAppIdentifier(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl).trim());
  } catch {
    return { error: 'invalid_url' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'apps.apple.com' || host.endsWith('.apps.apple.com')) {
    const m = parsed.pathname.match(/\/id(\d+)/);
    if (!m) return { error: 'unsupported_url' };
    return { platform: 'ios', appId: m[1] };
  }
  if (host === 'play.google.com' || host.endsWith('.play.google.com')) {
    const pkg = parsed.searchParams.get('id');
    if (!pkg) return { error: 'unsupported_url' };
    return { platform: 'android', appId: pkg };
  }
  return { error: 'unsupported_url' };
}

// Best-effort: pull up to 5 list items from a markdown section whose heading
// matches one of the given patterns. Returns [] when the section is absent.
// Reports are LLM-generated markdown, so there are no structured fields.
function extractReportListItems(markdown, headerPatterns) {
  if (!markdown || typeof markdown !== 'string') return [];
  const items = [];
  let inSection = false;
  for (const line of markdown.split('\n')) {
    const hm = line.match(/^#{1,4}\s+(.+?)\s*$/);
    if (hm) {
      const title = hm[1].replace(/[*_`]/g, '').trim();
      inSection = headerPatterns.some((p) => p.test(title));
      continue;
    }
    if (!inSection) continue;
    const bm = line.match(/^\s*(?:\d+[.)]|[-*+])\s+(.+?)\s*$/);
    if (bm) {
      const text = bm[1]
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .trim();
      if (text) items.push(text);
      if (items.length >= 5) break;
    }
  }
  return items;
}

app.get('/api/quick-lookup', async (req, res) => {
  try {
    const { url } = req.query;
    if (!url || typeof url !== 'string' || !url.trim()) {
      return res.status(400).json({ error: 'URL is required' });
    }

    // Rate limit check (before doing any work)
    const ip = req.ip || 'unknown';
    const today = new Date().toISOString().slice(0, 10);
    const bucketKey = `${today}:${ip}`;
    const used = quickLookupBuckets.get(bucketKey) || 0;
    if (used >= QUICK_LOOKUP_DAILY_LIMIT) {
      return res.status(429).json({ error: 'Daily free limit reached, try tomorrow' });
    }
    quickLookupBuckets.set(bucketKey, used + 1);
    if (quickLookupBuckets.size > 10000) {
      for (const k of quickLookupBuckets.keys()) {
        if (!k.startsWith(today)) quickLookupBuckets.delete(k);
      }
    }

    const ident = extractAppIdentifier(url);
    if (ident.error) {
      return res.status(400).json({
        error: ident.error === 'invalid_url'
          ? 'Please paste a valid URL'
          : 'Please paste an App Store or Google Play link'
      });
    }

    let report = null;
    let hashUrl = null;

    // Strategy 1: exact hash of the raw URL (identical to /api/analyze)
    const rawHash = generateUrlHash(url);
    const cached = analysisCache.get(rawHash);
    if (cached && !isRecordEntryExpired(cached)) {
      report = { appDetails: cached.appDetails, reviewsSummary: cached.reviewsSummary, finalReport: cached.finalReport };
      hashUrl = rawHash;
    } else {
      const { data, error } = await supabase
        .from('analysis_reports')
        .select('hash_url, timestamp')
        .eq('hash_url', rawHash)
        .single();
      if (!error && data && !isRecordEntryExpired({ timestamp: data.timestamp })) {
        try {
          const full = await getReportFromStorage(rawHash);
          report = { appDetails: full.appDetails, reviewsSummary: full.reviewsSummary, finalReport: full.finalReport };
          hashUrl = rawHash;
          analysisCache.set(rawHash, {
            ...full,
            getShareLink: () => `${process.env.CLIENT_ORIGIN}/shared-app-report/${rawHash}`
          });
        } catch (e) {
          console.error('quick-lookup storage error:', e.message);
        }
      }
    }

    // Strategy 2: same app, different URL string — match stored app_url by app id
    if (!report) {
      const likePattern = ident.platform === 'ios' ? `%id${ident.appId}%` : `%id=${ident.appId}%`;
      const { data, error } = await supabase
        .from('analysis_reports')
        .select('hash_url, timestamp')
        .ilike('app_url', likePattern)
        .order('timestamp', { ascending: false })
        .limit(1)
        .single();
      if (!error && data && !isRecordEntryExpired({ timestamp: data.timestamp })) {
        try {
          const full = await getReportFromStorage(data.hash_url);
          report = { appDetails: full.appDetails, reviewsSummary: full.reviewsSummary, finalReport: full.finalReport };
          hashUrl = data.hash_url;
        } catch (e) {
          console.error('quick-lookup storage error (fallback):', e.message);
        }
      }
    }

    if (!report) {
      return res.json({ found: false });
    }

    const topComplaints = extractReportListItems(report.finalReport, [/pain point/i, /complaint/i]);
    const topRequests = extractReportListItems(report.finalReport, [/requested feature/i, /feature request/i]);

    return res.json({
      found: true,
      appTitle: report.appDetails?.title,
      platform: report.appDetails?.platform || ident.platform,
      avgRating: report.reviewsSummary?.averageRating,
      reviewsCount: report.reviewsSummary?.totalReviews,
      ...(topComplaints.length ? { topComplaints } : {}),
      ...(topRequests.length ? { topRequests } : {}),
      shareLink: `${process.env.CLIENT_ORIGIN}/shared-app-report/${hashUrl}`
    });
  } catch (error) {
    console.error('Error in quick-lookup:', error);
    res.status(500).json({ error: 'Lookup failed, please try again' });
  }
});

// Optional: Add a route to clear or inspect the cache (for debugging)
app.get('/api/cache-stats', (req, res) => {
 res.json({
   analysisCache: {
     size: analysisCache.size,
     keys: Array.from(analysisCache.keys())
   },
   comparisonCache: {
     size: comparisonCache.size,
     keys: Array.from(comparisonCache.keys())
   }
 });
});

// Function to remove expired cache entries
const removeExpiredCacheEntries = async () => {
 const expirationThreshold = Date.now() - (RECORD_EXPIRATION_HOURS * 60 * 60 * 1000);

 // Remove expired entries from analysisCache
 for (const [key, entry] of analysisCache.entries()) {
   if (entry.timestamp < expirationThreshold) {
     analysisCache.delete(key);
     await removeEntryFromSupabase(key);
   }
 }

 // Remove expired entries from comparisonCache
 for (const [key, entry] of comparisonCache.entries()) {
   if (entry.timestamp < expirationThreshold) {
     comparisonCache.delete(key);
     await removeEntryFromSupabase(key);
   }
 }

 // Remove expired entries from Supabase
 await removeExpiredEntriesFromSupabase();
};

// Schedule periodic cache cleanup
const CLEANUP_INTERVAL = 24 * 60 * 60 * 1000; // 24 hours
setInterval(removeExpiredCacheEntries, CLEANUP_INTERVAL);

// Health check endpoint
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    availableProviders: Object.keys(LLM_PROVIDERS),
    currentProvider: process.env.LLM_PROVIDER || 'ollama'
  });
});

// LLM health check: verifies the configured Gemini model is still served by
// Google and the API key can generate. Catches silent breakage like the
// 2026-06-01 gemini-2.0-flash retirement (analysis was broken for ~4 months
// with nobody noticing). Polled by the daily monitoring cron; notifies on failure.
// The API key never leaves the server: only ok/boolean details are returned.
const llmHealthCache = { at: 0, result: null };

// ---- Generation outcome tracking (failure monitoring) ----
// In-memory ring buffer of recent /api/analyze and /api/compare outcomes.
// Survives as long as the instance stays warm (keepwarm pings every 10 min).
// Exposed via /api/health/generations for the daily monitor cron.
const genOutcomes = []; // {t: epoch ms, ok: bool, endpoint: string, error?: string}
const GEN_OUTCOME_MAX = 200;
function trackGeneration(endpoint, ok, error) {
  genOutcomes.push({
    t: Date.now(),
    ok: !!ok,
    endpoint,
    error: error ? String(error).slice(0, 200) : undefined,
  });
  if (genOutcomes.length > GEN_OUTCOME_MAX) {
    genOutcomes.splice(0, genOutcomes.length - GEN_OUTCOME_MAX);
  }
}

app.get('/api/health/generations', (req, res) => {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const recent = genOutcomes.filter(o => o.t >= since);
  const failed = recent.filter(o => !o.ok);
  res.json({
    ok: true,
    windowHours: 24,
    success: recent.length - failed.length,
    failed: failed.length,
    recentFailures: failed.slice(-10).map(f => ({
      at: new Date(f.t).toISOString(),
      endpoint: f.endpoint,
      error: f.error,
    })),
    checkedAt: new Date().toISOString(),
  });
});
app.get('/api/health/llm', async (req, res) => {
  const now = Date.now();
  if (llmHealthCache.result && now - llmHealthCache.at < 5 * 60 * 1000) {
    return res.json({ ...llmHealthCache.result, cached: true });
  }
  const provider = LLM_PROVIDERS['gemini'];
  const model = provider.resolveModel();
  const started = Date.now();
  try {
    // 1. Is the model still listed by Google?
    const listResp = await fetch(`${provider.url}?key=${provider.apiKey}`);
    let listed = false;
    if (listResp.ok) {
      const listData = await listResp.json();
      const names = (listData.models || []).map(m => String(m.name || '').replace(/^models\//, ''));
      listed = names.includes(model);
    }
    // 2. Can the key actually generate? (tiny fixed ping, negligible cost)
    let pingOk = false;
    let pingError = null;
    try {
      const out = await provider.generateResponse(model, 'Reply with exactly this word: ok');
      pingOk = /\bok\b/i.test(String(out || ''));
    } catch (e) {
      pingError = String(e && e.message || e).slice(0, 200);
    }
    const result = {
      ok: listed && pingOk,
      model,
      listed,
      pingOk,
      pingError,
      ms: Date.now() - started,
      checkedAt: new Date().toISOString(),
    };
    llmHealthCache.at = now;
    llmHealthCache.result = result;
    res.json(result);
  } catch (e) {
    const result = { ok: false, model, error: String(e && e.message || e).slice(0, 200), checkedAt: new Date().toISOString() };
    llmHealthCache.at = now;
    llmHealthCache.result = result;
    res.json(result);
  }
});

// AI Visibility (GEO-style) test: which models know an app, and do they
// recommend it for non-branded category questions? A full run takes ~70s —
// longer than the site CDN's proxy waits — so POST starts an in-memory
// async job and returns 202 immediately; the client polls the run until
// done. A per-IP cooldown in the service protects the free-tier quotas.
app.get('/api/ai-visibility/models', (req, res) => {
  res.json({ models: getPanelStatus() });
});

app.post('/api/ai-visibility', (req, res) => {
  const clean = (v, max) =>
    typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
  const name = clean(req.body?.name, 80);
  const category = clean(req.body?.category, 60);
  const description = clean(req.body?.description, 600);
  if (!name) {
    return res.status(400).json({ error: 'name is required' });
  }
  if (!category && !description) {
    return res.status(400).json({ error: 'category or description is required' });
  }
  // Key the cooldown on the real client (first x-forwarded-for entry — the
  // CDN proxy's own egress IP would otherwise be shared by every visitor).
  const ip = clientIpFromRequest(req);
  const cooldown = cooldownStatus(ip);
  if (!cooldown.ok) {
    return res.status(429).json({
      error: 'Runs are spaced ~30s apart to protect free model quotas.',
      retryAfterSeconds: cooldown.retryAfterSeconds,
    });
  }
  markRunStarted(ip);
  const job = startAiVisibilityJob({ name, category, description });
  res.status(202).json({ runId: job.id, status: 'running' });
});

app.get('/api/ai-visibility/runs/:runId', (req, res) => {
  const job = getAiVisibilityJob(req.params.runId);
  if (!job) {
    return res.status(404).json({ error: 'Run not found (it may have expired).' });
  }
  if (job.status === 'running') {
    return res.json({
      status: 'running',
      elapsedSeconds: Math.floor((Date.now() - job.createdAt) / 1000),
    });
  }
  if (job.status === 'error') {
    return res.json({ status: 'error', error: job.error });
  }
  return res.json({ status: 'done', result: job.result });
});

// --- AI Visibility inside the app report -----------------------------------
// The report page knows which app it is showing (hashUrl = the report's
// share id), so unlike the standalone tool the visitor never types the
// app name/category/description: the server resolves them from the stored
// analysis metadata. The latest result per app is persisted (see
// services/appGeo.js) and served while fresh (GEO_APP_CACHE_DAYS), so
// repeat visits don't burn free-tier model quota.

// hashUrl -> runId for app runs currently executing, so a second POST
// for the same app joins the in-flight run instead of starting a twin.
const geoAppInFlight = new Map();

// Best-effort store category ("genre") for an analyzed app. The
// analysis_reports row stores no category, so resolve it live from the
// store listing — the same scraper calls the analysis itself used — and
// let the caller cache it in the GEO record for future runs. Any failure
// (or a slow store) resolves to null: the stored description alone still
// drives question generation.
async function resolveGeoCategory(row) {
  const url = row?.app_url || '';
  const attempt = async () => {
    if (url.includes('apps.apple.com')) {
      const details = await getAppDetails(extractAppStoreId(url), extractAppStoreCountry(url));
      return details?.genre || null;
    }
    if (url.includes('play.google.com')) {
      const details = await fetchGooglePlayDetails(
        extractGooglePlayId(url),
        extractGooglePlayCountry(url)
      );
      return details?.genre || null;
    }
    return null;
  };
  try {
    return await Promise.race([
      attempt(),
      new Promise((resolve) => setTimeout(() => resolve(null), 10_000)),
    ]);
  } catch {
    return null;
  }
}

app.get('/api/ai-visibility/apps/:hashUrl', async (req, res) => {
  const { hashUrl } = req.params;
  if (!isValidShareId(hashUrl)) {
    return res.status(400).json({ error: 'Invalid app id.' });
  }
  let record = null;
  try {
    record = await loadGeoRecord(hashUrl);
  } catch (e) {
    console.error('Failed to load GEO record:', hashUrl, e?.message || e);
    return res.status(503).json({ error: 'AI visibility data is temporarily unavailable.' });
  }
  if (!record?.latest) {
    return res.json({ hasResult: false, cacheDays: GEO_APP_CACHE_DAYS });
  }
  return res.json({
    hasResult: true,
    result: record.latest,
    history: record.history || [],
    app: record.app || null,
    generatedAt: record.latest.generatedAt,
    fresh: isFreshRecord(record),
    cacheDays: GEO_APP_CACHE_DAYS,
  });
});

app.post('/api/ai-visibility/apps/:hashUrl/run', async (req, res) => {
  const { hashUrl } = req.params;
  if (!isValidShareId(hashUrl)) {
    return res.status(400).json({ error: 'Invalid app id.' });
  }

  // The app must have an analysis report — its stored row is also where
  // name/description come from (the client never supplies them).
  let row = null;
  try {
    const { data, error } = await supabase
      .from('analysis_reports')
      .select('app_title, description, platform, app_url')
      .eq('hash_url', hashUrl)
      .maybeSingle();
    if (error) throw error;
    row = data;
  } catch (e) {
    console.error('GEO app lookup failed:', hashUrl, e?.message || e);
    return res.status(503).json({ error: 'AI visibility is temporarily unavailable.' });
  }
  if (!row) {
    return res.status(404).json({ error: 'No analysis report found for this app.' });
  }

  let record = null;
  try {
    record = await loadGeoRecord(hashUrl);
  } catch {
    record = null; // unreadable record must not block a fresh run
  }

  const force = req.body?.force === true;
  const plan = planAppRun({ record, force });
  if (plan.action === 'cached') {
    return res.json({
      status: 'cached',
      result: plan.result,
      generatedAt: plan.result.generatedAt,
      cacheDays: GEO_APP_CACHE_DAYS,
    });
  }

  // A run for this app is already going: hand back its id so the client
  // polls the same job instead of doubling the quota burn.
  const inFlightId = geoAppInFlight.get(hashUrl);
  if (inFlightId) {
    const existing = getAiVisibilityJob(inFlightId);
    if (existing && existing.status === 'running') {
      return res.status(202).json({ runId: existing.id, status: 'running' });
    }
    geoAppInFlight.delete(hashUrl);
  }

  // Same per-IP spacing as the standalone tool — force bypasses the
  // 7-day freshness cache, never the cooldown.
  const ip = clientIpFromRequest(req);
  const cooldown = cooldownStatus(ip);
  if (!cooldown.ok) {
    return res.status(429).json({
      error: 'Runs are spaced ~30s apart to protect free model quotas.',
      retryAfterSeconds: cooldown.retryAfterSeconds,
    });
  }
  markRunStarted(ip);

  const name = String(row.app_title || '').trim();
  if (!name) {
    return res.status(422).json({ error: 'This report has no app name to test.' });
  }
  const description = String(row.description || '');
  // Category: reuse the one cached by a previous run when present; only
  // the first run for an app pays the live store lookup.
  const category = record?.app?.category || (await resolveGeoCategory(row)) || '';

  const job = startAiVisibilityJob(
    { name, category, description },
    {
      onDone: async (result) => {
        geoAppInFlight.delete(hashUrl);
        try {
          const updated = buildGeoRecord(record, result, {
            hashUrl,
            name,
            category: category || null,
            platform: row.platform || null,
          });
          await saveGeoRecord(hashUrl, updated);
        } catch (e) {
          console.error('Failed to persist GEO result:', hashUrl, e?.message || e);
        }
      },
      onError: () => {
        geoAppInFlight.delete(hashUrl);
      },
    }
  );
  geoAppInFlight.set(hashUrl, job.id);
  return res.status(202).json({ runId: job.id, status: 'running' });
});

// Sitemap endpoint
app.get('/sitemap.xml', async (req, res) => {
  try {
    const origin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
    const sitemap = await generateSitemap(origin);

    res.header('Content-Type', 'application/xml');
    res.header('Content-Length', Buffer.byteLength(sitemap));
    // Cache for an hour at CDNs/proxies (Netlify proxies this path);
    // the XML itself is also cached in-process for an hour.
    res.header('Cache-Control', 'public, max-age=3600');
    // Deploy check: 'storage-verified' once the sitemap_app_reports() migration is applied.
    const meta = getSitemapMeta();
    if (meta) {
      res.header('X-Sitemap-Source', meta.storageVerified ? 'storage-verified' : 'db-only');
      res.header('X-Sitemap-Counts', `app=${meta.appReports}; competitor=${meta.competitorReports}; static=${meta.staticRoutes}`);
    }
    res.send(sitemap);
  } catch (error) {
    console.error('Error serving sitemap:', error);
    res.status(500).send('Error generating sitemap');
  }
});

// Modify server startup to load cache
const startServer = async () => {
  try {
    // Load existing analyses from database
    await loadCacheFromDatabase();

    // Start the server first, then build the sitemap in the background.
    // initializeSitemap() used to block startup while paging the entire
    // analysis_reports table, which made deploys hang and /sitemap.xml
    // requests time out on Render.
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });

    initializeSitemap().catch((err) => {
      console.error('Background sitemap initialization failed:', err);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
};

// Call the startup function
startServer();

// Initialize Gemini
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
const model = genAI.getGenerativeModel({
  model: process.env.GEMINI_MODEL || 'gemini-3.5-flash',
  generationConfig: {
    maxOutputTokens: 8192,
    temperature: 0.7,
    topK: 40,
    topP: 0.95,
  }
})

// Helper function to handle function calls
async function handleFunctionCalls(functionCalls, chat, res) {
  // Use Promise.all to handle multiple function calls concurrently
  const responsePromises = functionCalls.map(async (functionCall) => {
    const functionName = functionCall.name;

    // Send status update for each tool call
    res.write(JSON.stringify({
      status: { type: 'tool', message: `Executing ${functionName}...` }
    }) + '\n');

    const functionArgs = functionCall.args;

    console.log(`Function call detected: ${functionName} with args:`, functionArgs);

    // Execute the function
    const functionToCall = availableFunctions[functionName];
    if (functionToCall) {
      try {
        const functionResult = await functionToCall(functionArgs);

        console.log(`Function result:`, functionResult);

        // Send function response back to the model
        return {
          functionResponse: {
            name: functionName,
            response: {
              content: JSON.stringify(functionResult),
            },
          },
        };
      } catch (error) {
        console.error(`Error executing function ${functionName}:`, error);
        // Send an error response back to the model
        return {
          functionResponse: {
            name: functionName,
            response: {
              content: JSON.stringify({ error: `Error executing function ${functionName}: ${error.message}` }),
            },
          },
        };
      }
    } else {
      console.error(`Function not found: ${functionName}`);
      // Send an error response back to the model
      return {
        functionResponse: {
          name: functionName,
          response: {
            content: JSON.stringify({ error: `Function not found: ${functionName}` }),
          },
        },
      };
    }
  });

  // Wait for all function calls to complete
  const functionResponses = await Promise.all(responsePromises);

  // Send all function responses back to the model in one go
  const nextResult = await chat.sendMessage(functionResponses);
  const nextResponse = await nextResult.response;

  const nextText = nextResponse.text();

  console.log('Generated response text:', nextText.slice(0, 100), '...');

  // Stream response in chunks without citations
  const chunkSize = 100;
  for (let i = 0; i < nextText.length; i += chunkSize) {
    const chunk = nextText.slice(i, i + chunkSize);
    if (chunk.trim()) { // Ensure the chunk is not empty
      res.write(JSON.stringify({ chunk }) + '\n');
    }
  }
}

// Add near other helper functions
async function performRagSearch(query, res) {
  try {
    const queryEmbedding = await embeddingService.generateEmbedding(query);
    console.log('Generated embedding for query');

    const matches = await embeddingService.searchSimilar(
      queryEmbedding,
      RAG_SIMILARITY_THRESHOLD,
      RAG_INITIAL_LIMIT
    );

    res.write(JSON.stringify({
      status: { type: 'rag', message: `Found ${matches.length} relevant matches...` }
    }) + '\n');
    console.log('Found matches:', matches.length);

    if (matches.length === 0) {
      return { contextMessages: [], citations: [] };
    }

    const reportIds = matches.map(match => match.report_id);
    const { data: apps, error: appsError } = await supabase
      .from('analysis_reports')
      .select('id, app_title, description, hash_url')
      .in('id', reportIds);

    if (appsError) {
      throw new Error('Failed to fetch app details for citations');
    }

    const appsWithSimilarity = await Promise.all(apps.map(async app => {
      if (!app.description) return { ...app, descriptionSimilarity: 0 };
      const descriptionEmbedding = await embeddingService.generateEmbedding(app.description);
      const similarity = calculateCosineSimilarity(queryEmbedding, descriptionEmbedding);
      return { ...app, descriptionSimilarity: similarity };
    }));

    const relevantApps = appsWithSimilarity
      .filter(app => app.descriptionSimilarity > RAG_SIMILARITY_THRESHOLD)
      .sort((a, b) => b.descriptionSimilarity - a.descriptionSimilarity);

    const appDetailsMap = relevantApps.reduce((map, app) => {
      map[app.id] = {
        appTitle: app.app_title,
        description: app.description,
        shareLink: `${process.env.CLIENT_ORIGIN}/shared-app-report/${app.hash_url}`,
        descriptionSimilarity: app.descriptionSimilarity,
        matches: [],
      };
      return map;
    }, {});

    matches.forEach(match => {
      const app = appDetailsMap[match.report_id];
      if (app) {
        const combinedSimilarity = (match.similarity + app.descriptionSimilarity) / 2;
        app.matches.push({
          content: match.content,
          similarity: combinedSimilarity,
        });
      }
    });

    const citations = Object.values(appDetailsMap)
      .sort((a, b) => {
        const aMaxSim = Math.max(...(a.matches?.map(m => m.similarity) || [0]));
        const bMaxSim = Math.max(...(b.matches?.map(m => m.similarity) || [0]));
        return bMaxSim - aMaxSim;
      })
      .map(app => ({ ...app, matches: app.matches || [] }));

    const contextMessages = matches.map(match => ({
      role: 'user',
      parts: [{ text: `[Source ${appDetailsMap[match.report_id]?.appTitle || 'Unknown App'}]: ${match.content}` }],
    }));

    return { contextMessages, citations };
  } catch (error) {
    console.error('RAG search failed:', error);
    return { contextMessages: [], citations: [] };
  }
}

// Update chat endpoint
app.post('/api/chat', async (req, res) => {
  try {
    const { message, promptId, history = [] } = req.body;
    if (!message) return res.status(400).json({ error: 'Message is required' });

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Transfer-Encoding', 'chunked');
    console.log('Received message:', message);

    let contextMessages = [];
    let citations = [];

    const ENABLE_RAG = process.env.ENABLE_RAG === 'true';

    if (ENABLE_RAG) {
      res.write(JSON.stringify({
        status: { type: 'rag', message: 'Searching knowledge base...' }
      }) + '\n');

      const combinedContext = history.map(msg => msg.content).join('\n') + '\n' + message;
      const { contextMessages: ragContext, citations: ragCitations } =
        await performRagSearch(combinedContext, res);

      contextMessages = ragContext;
      citations = ragCitations;

      if (citations.length > 0) {
        res.write(JSON.stringify({ citations }) + '\n');
      }
    }

    // Format history for Gemini API
    const formattedHistory = history.map(msg => ({
      role: msg.role === 'assistant' ? 'model' : msg.role,
      parts: [{ text: String(msg.content || '') }],
    }));

    // Add RAG context to history
    const fullHistory = [...contextMessages, ...formattedHistory];

    // Format context with template if promptId is provided
    let promptTemplate;
    if (promptId && promptConfig.chatPrompts[promptId]) {
      promptTemplate = promptConfig.chatPrompts[promptId].template;
    }

    // Format the prompt with context and query if template exists
    const formattedPrompt = promptTemplate
      ? promptTemplate
          .replace('{context}', contextMessages.map(msg => msg.parts[0].text).join('\n\n'))
          .replace('{query}', message)
      : message;

    // Initialize chat with context and history
    const chat = model.startChat({
      history: fullHistory,
      systemInstruction: {
        parts: [
          { text: "You are a helpful AI assistant that analyzes app reviews and provides insights. When using tools, think step-by-step and explain your reasoning before calling a tool. If a tool requires an ID, and you only have the name, use the appropriate search tool first to find the ID." },
        ],
      },
      generationConfig: {
        maxOutputTokens: 8192,
        temperature: 0.7,
        topK: 40,
        topP: 0.95,
      },
      safetySettings: [
        {
          category: HarmCategory.HARM_CATEGORY_HARASSMENT,
          threshold: HarmBlockThreshold.BLOCK_NONE, // Example: Default or adjust as needed
        },
        {
          category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
          threshold: HarmBlockThreshold.BLOCK_NONE, // Example: Default or adjust as needed
        },
        {
          category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
          // Adjust this threshold to be less strict if needed for your use case
          // Options: BLOCK_NONE, BLOCK_LOW_AND_ABOVE, BLOCK_MEDIUM_AND_ABOVE, BLOCK_ONLY_HIGH
          threshold: HarmBlockThreshold.BLOCK_NONE,
        },
        {
          category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
          threshold: HarmBlockThreshold.BLOCK_NONE, // Example: Default or adjust as needed
        },
      ],
      tools: [
        {
          functionDeclarations: functionDeclarations,
        },
      ],
    });

    // Send message and get response
    const result = await chat.sendMessage(formattedPrompt);
    const response = await result.response;

    console.log('Received response:', response);

    // Before function calls, update status
    const functionCalls = response.functionCalls();
    if (functionCalls && functionCalls.length > 0) {
      res.write(JSON.stringify({
        status: { type: 'tool', message: 'Calling external tools to gather information...' }
      }) + '\n');
      await handleFunctionCalls(functionCalls, chat, res);
    } else {
      // Processing response
      res.write(JSON.stringify({
        status: { type: 'thinking', message: 'Generating response...' }
      }) + '\n');
      const text = response.text();

      // console.log('Generated response text:', text.slice(0, 100), '...');
      console.log('Generated response text:', text);

      // Stream response in chunks without citations
      const chunkSize = 100;
      for (let i = 0; i < text.length; i += chunkSize) {
        const chunk = text.slice(i, i + chunkSize);
        if (chunk.trim()) { // Ensure the chunk is not empty
          res.write(JSON.stringify({ chunk }) + '\n');
        }
      }
    }

    res.end();
  } catch (error) {
    console.error('Chat error:', error);
    res.write(JSON.stringify({
      status: { type: 'thinking', message: 'An error occurred. Please try again.' }
    }) + '\n');
    if (!res.headersSent) {
      res.status(500).json({ error: 'Error processing chat message', details: error.message });
    }
    res.end();
  }
});

// Endpoint to fetch predefined prompts
app.get('/api/prompts', (req, res) => {
  const prompts = Object.values(promptConfig.chatPrompts)
  console.log('Sending prompts:', prompts) // Debug log
  res.json({ prompts })
})

// Function to get report from storage with retries
async function getReportFromStorage(hashUrl, retries = 3) {
    const folderStructure = `${hashUrl.slice(0, 2)}/${hashUrl.slice(2, 4)}/`;
    const fileName = `${folderStructure}${hashUrl}.zip`;

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            console.log(`📥 Fetching report for ${hashUrl} (attempt ${attempt}/${retries})`, {
                path: fileName,
                bucket: 'reports'
            });

            const { data, error } = await supabase.storage
                .from('reports')
                .download(fileName);

            if (error) {
                const info = await storageErrorInfo(error);
                console.error(`❌ Storage error for ${hashUrl}:`, info);

                // Check if we should retry
                const status = Number(info.status);
                if (attempt < retries && (status === 429 || status >= 500)) {
                    const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
                    console.log(`⏳ Retrying in ${delay}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    continue;
                }

                if (classifyStorageError(info) === 'not_found') {
                    console.warn(`⚠️ File not found in storage: ${fileName}`);
                    throw new Error('FILE_NOT_FOUND');
                }

                throw error;
            }

            if (!data) {
                throw new Error('NO_DATA_RETURNED');
            }

            // Convert blob to ArrayBuffer
            let arrayBuffer;
            if (data instanceof Blob) {
                arrayBuffer = await data.arrayBuffer();
            } else if (data instanceof ArrayBuffer) {
                arrayBuffer = data;
            } else if (data.buffer instanceof ArrayBuffer) {
                arrayBuffer = data.buffer;
            } else {
                console.error(`❌ Unexpected data type for ${hashUrl}:`, typeof data);
                throw new Error('INVALID_DATA_TYPE');
            }

            // Load zip from ArrayBuffer
            const zip = await JSZip.loadAsync(arrayBuffer);
            const reportFile = zip.file('report.txt');

            if (!reportFile) {
                throw new Error('REPORT_NOT_IN_ZIP');
            }

            // Get content as text
            const content = await reportFile.async('string');

            try {
                const parsed = JSON.parse(content);
                console.log(`✅ Successfully loaded report for ${hashUrl}`);
                return parsed;
            } catch (parseError) {
                console.error(`❌ Invalid JSON in report for ${hashUrl}:`, parseError);
                throw new Error('INVALID_JSON');
            }
        } catch (error) {
            const finalAttempt = attempt === retries;
            const isFatal = error.message === 'FILE_NOT_FOUND';

            console.warn(`⚠️ ${finalAttempt ? 'Final attempt' : `Attempt ${attempt}`} failed for ${hashUrl}:`, {
                error: error.message,
                fatal: isFatal
            });

            if (finalAttempt || isFatal) {
                throw error;
            }
        }
    }
}

// Update loadCacheFromDatabase to handle missing files gracefully
async function loadCacheFromDatabase() {
    try {
        const { data: analysisData, error: analysisError } = await supabase
            .from('analysis_reports')
            .select('hash_url, timestamp')
            .order('timestamp', { ascending: false })
            .limit(ANALYSIS_CACHE_MAX_SIZE);

        if (analysisError) {
            console.error('Error loading analysis cache from database:', analysisError);
        } else {
            let loadedCount = 0;
            let storageErrorCount = 0;

            // Populate the analysis cache with loaded entries
            for (const entry of analysisData) {
                try {
                    const fullReport = await getReportFromStorage(entry.hash_url);
                    const cacheEntry = {
                        ...fullReport,
                        getShareLink: () => `${process.env.CLIENT_ORIGIN}/shared-app-report/${entry.hash_url}`
                    };
                    analysisCache.set(entry.hash_url, cacheEntry);
                    loadedCount++;
                } catch (error) {
                    storageErrorCount++;
                    console.warn(`⚠️ Storage error for ${entry.hash_url}:`, {
                        error: error.message,
                        shouldCleanup: process.env.AUTO_CLEANUP_MISSING_REPORTS === 'true'
                    });

                    // Only cleanup if explicitly enabled
                    if (process.env.AUTO_CLEANUP_MISSING_REPORTS === 'true') {
                        console.log(`🧹 Cleaning up database record for ${entry.hash_url}`);
                        await removeEntryFromSupabase(entry.hash_url);
                    }
                }
            }

            console.log(`📊 Cache loading summary:`, {
                total: analysisData.length,
                loaded: loadedCount,
                storageErrors: storageErrorCount
            });
        }

        // Load latest comparison reports up to cache size limit
        const { data: comparisonData, error: comparisonError } = await supabase
            .from('comparison_reports')
            .select('*')
            .order('timestamp', { ascending: false })
            .limit(COMPARISON_CACHE_MAX_SIZE);

        if (comparisonError) {
            console.error('Error loading comparison cache from database:', comparisonError);
        } else {
            comparisonData.forEach(entry => {
                const hashUrl = entry.hash_url;
                const cacheEntry = {
                  competitors: JSON.parse(entry.competitors),
                  finalReport: entry.final_report,
                  timestamp: entry.timestamp,
                  urls: entry.urls,
                  getShareLink: () => `${process.env.CLIENT_ORIGIN}/shared-competitor-report/${hashUrl}`
                };
                comparisonCache.set(hashUrl, cacheEntry);
            });

            console.log(`Loaded ${comparisonData.length} comparison reports from database`);
        }
    } catch (catchError) {
        console.error('Unexpected error loading cache:', catchError);
    }
}

// Add after existing routes
app.get('/api/search-apps', async (req, res) => {
  try {
    const { query, platform } = req.query;

    if (!query) {
      return res.status(400).json({ error: 'Search query is required' });
    }

    let results = [];

    if (platform === 'google-play' || !platform) {
      try {
        // Check cache first
        let playResults = searchCache['google-play'].search(query);

        if (!playResults) {
          playResults = await availableFunctions.google_play_search({
            term: query,
            num: 5,
            lang: 'en',
            country: 'us'
          });

          if (!playResults.error) {
            // Cache the results
            searchCache['google-play'].insert(query, playResults);
          }
        }

        if (!playResults.error) {
          results.push(...playResults.map(app => ({
            title: app.title,
            appUrl: app.url,
            icon: app.icon,
            developer: app.developer,
            platform: 'google-play',
            score: app.score
          })));
        }
      } catch (error) {
        console.error('Google Play search error:', error);
      }
    }

    if (platform === 'app-store' || !platform) {
      try {
        // Check cache first
        let appStoreResults = searchCache['app-store'].search(query);

        if (!appStoreResults) {
          appStoreResults = await availableFunctions.app_store_search({
            term: query,
            num: 5,
            country: 'us'
          });

          if (!appStoreResults.error) {
            // Cache the results
            searchCache['app-store'].insert(query, appStoreResults);
          }
        }

        if (!appStoreResults.error) {
          results.push(...appStoreResults.map(app => ({
            title: app.title,
            appUrl: app.url,
            icon: app.icon,
            developer: app.developer,
            platform: 'app-store',
            score: app.score
          })));
        }
      } catch (error) {
        console.error('App Store search error:', error);
      }
    }

    res.json({ results });
  } catch (error) {
    console.error('App search error:', error);
    res.status(500).json({ error: 'Failed to search apps' });
  }
});

// Verify Stripe payment session and update user quota
app.get('/api/verify-session', async (req, res) => {
  const { session_id } = req.query;
  res.setHeader('Content-Type', 'application/json');
  if (!stripe) return res.status(500).json({ success: false, error: 'Stripe not configured' });
  if (!session_id) return res.status(400).json({ success: false, error: 'Missing session_id' });
  try {
    console.log('[VERIFY SESSION] session_id:', session_id);
    const session = await stripe.checkout.sessions.retrieve(session_id);
    console.log('[VERIFY SESSION] Stripe session:', session);
    if (session.payment_status === 'paid') {
      // One-time payment flow
      if (session.mode === 'payment') {
        const userEmail = session.customer_email;
        const datasets = parseInt(session.metadata?.datasets || '0', 10);
        const amount = session.amount_total;
        if (userEmail && datasets > 0) {
          // Use the atomic function to apply credits and record payment
          const { data, error } = await supabase.rpc('apply_payment_and_credit', {
            p_user_email: userEmail,
            p_stripe_session_id: session.id,
            p_amount: amount,
            p_datasets: datasets,
          });
          if (error) {
            console.error('apply_payment_and_credit error:', error);
            return res.status(500).json({ success: false, error: 'Failed to apply payment and credit' });
          }
          if (data === false) {
            // Already processed
            return res.json({ success: true, message: 'Payment already processed.', type: 'one-time' });
          }
        }
        return res.json({ success: true, type: 'one-time' });
      }
      // Subscription flow
      if (session.mode === 'subscription') {
        // In production, we rely solely on webhooks to prevent race conditions.
        // This block provides immediate feedback in development environments without webhooks.
        if (process.env.NODE_ENV !== 'production') {
          console.log('[VERIFY SESSION] Handling subscription directly for dev/test environment.');
          const subscriptionId = session.subscription;
          if (subscriptionId) {
            const subscription = await stripe.subscriptions.retrieve(subscriptionId);
            const customerId = subscription.customer;

            const { data: user, error: userError } = await supabase
              .from('users')
              .select('id')
              .eq('stripe_customer_id', customerId)
              .single();

            if (userError || !user) {
              console.error(`[VERIFY SESSION] User not found for customer ID: ${customerId}`);
              return res.status(404).json({ success: false, error: 'User for subscription not found.' });
            }

            const priceId = subscription.items.data[0].price.id;
            const proPriceId = process.env.STRIPE_PRO_PRICE_ID;
            const unlimitedPriceId = process.env.STRIPE_UNLIMITED_PRICE_ID;

            if (priceId === proPriceId) {
              await supabase.from('users').update({ dataset_credits: 25 }).eq('id', user.id);
              console.log(`[VERIFY SESSION] ✅ Set Pro plan credits to 25 for user ${user.id}`);
            } else if (priceId === unlimitedPriceId) {
              await supabase.from('users').update({ dataset_credits: 999999 }).eq('id', user.id);
              console.log(`[VERIFY SESSION] ✅ Granted 'unlimited' credits to user ${user.id}`);
            } else {
              console.warn(`[VERIFY SESSION] 🤷‍♀️ Unknown priceId ${priceId} for active subscription. No credits assigned.`);
            }
          } else {
            console.warn('[VERIFY SESSION] Subscription mode checkout completed, but no subscription ID found.');
            return res.status(400).json({ success: false, error: 'Subscription ID missing from session.' });
          }
        } else {
          console.log('[VERIFY SESSION] In production. Skipping direct subscription handling, relying on webhook.');
        }

        // Always return success for the subscription flow on the frontend.
        return res.json({ success: true, type: 'subscription' });
      }
      // Fallback: unknown mode
      return res.json({ success: true, type: 'unknown' });
    } else {
      console.log('[VERIFY SESSION] Payment not completed. Status:', session.payment_status);
      return res.status(400).json({ success: false, error: 'Payment not completed' });
    }
  } catch (err) {
    console.error('[VERIFY SESSION] Error:', err);
    if (err.type === 'StripeInvalidRequestError' && err.message && err.message.includes('No such checkout.session')) {
      return res.status(404).json({ success: false, error: 'Invalid or expired session. Please try again.' });
    }
    return res.status(500).json({ success: false, error: 'Verification failed. Please try again later.' });
  }
});

// Configure session middleware BEFORE other middleware
const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || 'your_secret_key',
  resave: true,
  saveUninitialized: true, // Changed to true for debugging
  cookie: {
    secure: true,
    httpOnly: true,
    sameSite: 'none',
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
    domain: new URL(backendUrl).hostname // Use backend hostname
  },
  store: new session.MemoryStore() // Explicitly use memory store for testing
});

// Apply session middleware
app.use(sessionMiddleware);

// Initialize Passport and restore authentication state, if any
app.use(passport.initialize());
app.use(passport.session());

// Add cookie parser middleware
app.use(cookieParser());

// Passport Google OAuth strategy
passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: `${backendUrl}/auth/google/callback`
  },
  (accessToken, refreshToken, profile, done) => {
    return done(null, profile);
  }
));

passport.serializeUser((user, done) => {
  // Minimal user object
  const userData = {
    id: user.id || user.sub,
    displayName: user.displayName,
    email: (user.emails && user.emails.length > 0) ? user.emails[0].value : null,
    photo: (user.photos && user.photos.length > 0) ? user.photos[0].value : null,
    provider: user.provider
  };
  done(null, userData);
});

passport.deserializeUser((userData, done) => {
  if (userData) {
    done(null, userData);
  } else {
    done(new Error('User not found in session'));
  }
});

// Google OAuth routes
app.get('/auth/google', (req, res, next) => {
  // Create a state parameter to prevent CSRF
  const state = Math.random().toString(36).substring(7);
  res.cookie('oauth_state', state, {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    domain: new URL(backendUrl).hostname,
    path: '/',
    maxAge: 15 * 60 * 1000 // 15 minutes
  });
  passport.authenticate('google', {

    scope: ['profile', 'email'],
    state: state,
    prompt: 'select_account'
  })(req, res, next);
});

app.get('/auth/google/callback', async (req, res, next) => {
  passport.authenticate('google', { failureRedirect: '/' }, async (err, user) => {
    console.log('[Google OAuth Callback] err:', err);
    console.log('[Google OAuth Callback] user:', user);

    if (err || !user) {
      console.error('[Google OAuth Callback] Authentication failed', { err, user });
      return res.redirect('/?error=auth_failed');
       }

    req.logIn(user, async (err) => {
      if (err) {
        console.error('[Google OAuth Callback] Login failed', err);
        return res.redirect('/?error=login_failed');
      }

      try {
        const { supabase } = await import('./supabaseClient.js');
        const photoUrl = (user.photos && user.photos.length > 0) ? user.photos[0].value : null;

        // Check if user exists
        const { data: existingUser, error: fetchError } = await supabase
          .from('users')
          .select('id')
          .eq('google_id', user.id)
          .single();

        let dbUserId;
        if (!existingUser) {
          // New user: insert with 1 credits
          const { data: inserted, error: insertError } = await supabase
            .from('users')
            .insert({
              google_id: user.id,
              email: user.emails?.[0]?.value,
              display_name: user.displayName,
              photo_url: photoUrl,
              provider: user.provider,
              last_login: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              dataset_credits: 1
            })
            .select('id')
            .single();
          if (insertError) throw insertError;
          dbUserId = inserted.id;
        } else {
          dbUserId = existingUser.id;
          // Existing user: update info, do not touch credits
          await supabase
            .from('users')
            .update({
              email: user.emails?.[0]?.value,
              display_name: user.displayName,
              photo_url: photoUrl,
              provider: user.provider,
              last_login: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
            .eq('google_id', user.id);
        }

        // Create JWT token payload with database UUID
        const tokenPayload = {
          id: dbUserId,
          sub: dbUserId,
          displayName: user.displayName,
          email: user.emails?.[0]?.value,
          photo: photoUrl,
          provider: user.provider
        };

        console.log('Creating JWT token with payload:', tokenPayload);

        // Issue JWT
        const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: '24h' });

        // Redirect to frontend with token
        res.redirect(`${CLIENT_ORIGIN}/?token=${token}`);
      } catch (error) {
        console.error('[Google OAuth Callback] Auth callback error:', error);
        res.redirect('/?error=server_error');
      }
    });
  })(req, res, next);
});

app.get('/auth/logout', (req, res) => {
  req.logout(() => {
    // Clear session
    req.session.destroy((err) => {
      if (err) {
        console.error('Error destroying session:', err);
        return res.status(500).json({ error: 'Failed to logout' });
      }
      // Clear auth cookies
      res.clearCookie('connect.sid', {
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        domain: new URL(backendUrl).hostname,
        path: '/'
      });
      res.json({ success: true });
    });
  });
});

// Minimal Stripe checkout endpoint for Starter Pack (5 datasets, $1)
app.post('/create-checkout-session', verifyToken, async (req, res) => {
  if (!stripe) {
    return res.status(500).json({ error: 'Stripe not configured' });
  }
  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: '🚀 Starter Pack',
            description: 'Analyze up to 5 datasets. No subscription, no lock-in — just explore and see what you uncover.'
          },
          unit_amount: 100, // $1.00 in cents
        },
        quantity: 1,
      }],
      customer_email: req.user.email, // Use authenticated user's email
      client_reference_id: req.user.id, // Use user ID for reference
      mode: 'payment',
      success_url: `${process.env.CLIENT_ORIGIN || 'http://localhost:5173'}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.CLIENT_ORIGIN || 'http://localhost:5173'}/payment-cancel`,
      metadata: {
        datasets: '5',
        plan: 'starter'
      }
    });
    res.json({ sessionId: session.id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create checkout session', details: err.message });
  }
});

// Get user credits by email (protected route)
app.get('/api/user-credits', verifyToken, async (req, res) => {
  try {
    const userEmail = req.user.email;
    const userId = req.user.id;
    if (!userEmail) return res.status(400).json({ error: 'Missing user email' });
    // Check for active subscription
    const unlimitedPriceId = process.env.STRIPE_UNLIMITED_PRICE_ID;
    const { data: subscriptions, error: subError } = await supabase
      .from('user_subscriptions')
      .select('stripe_price_id')
      .eq('user_id', userId)
      .in('stripe_subscription_status', ['active', 'trialing', 'scheduled_for_cancellation']);
    if (subError && subError.code !== 'PGRST116') {
      console.error('Error checking subscription:', subError);
      return res.status(500).json({ error: 'Failed to check subscription' });
    }

    // Check if any of the active subscriptions is the Unlimited plan
    const hasUnlimitedPlan = subscriptions?.some(sub => sub.stripe_price_id === unlimitedPriceId);

    if (hasUnlimitedPlan) {
      return res.json({ credits: null, unlimited: true });
    }

    // For Pro plan or one-time credits, return the actual credit count
    const { data, error } = await supabase
      .from('users')
      .select('dataset_credits')
      .eq('email', userEmail)
      .single();
    if (error) {
      console.error('Error fetching user credits:', error);
      return res.status(500).json({ error: 'Failed to fetch credits' });
    }
    res.json({ credits: data?.dataset_credits ?? 0, unlimited: false });
  } catch (err) {
    console.error('Unexpected error in /api/user-credits:', err);
    res.status(500).json({ error: 'Unexpected error' });
  }
});

// Create a subscription checkout session
app.post('/create-subscription-session', verifyToken, async (req, res) => {
  if (!stripe) {
    return res.status(500).json({ error: 'Stripe not configured' });
  }
  const { priceId } = req.body;
  const userEmail = req.user.email;
  const userId = req.user.id;

  if (!priceId) {
    return res.status(400).json({ error: 'priceId is required' });
  }

  try {
    // Check if user already has a Stripe customer ID
    const { data: user, error } = await supabase
      .from('users')
      .select('stripe_customer_id')
      .eq('id', userId)
      .single();

    if (error && error.code !== 'PGRST116') { // PGRST116: No rows found
      console.error('Error fetching user from DB:', error);
      return res.status(500).json({ error: 'Database error' });
    }

    let customerId = user?.stripe_customer_id;

    // If user is not a Stripe customer yet, create one
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: userEmail,
        metadata: {
          userId: userId,
        },
      });
      customerId = customer.id;

      // Save customerId to our database
      await supabase
        .from('users')
        .update({ stripe_customer_id: customerId })
        .eq('id', userId);
    }

    const sessionParams = {
      payment_method_types: ['card'],
      mode: 'subscription',
      customer: customerId,
      line_items: [{
        price: priceId,
        quantity: 1,
      }],
      success_url: `${process.env.CLIENT_ORIGIN || 'http://localhost:5173'}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.CLIENT_ORIGIN || 'http://localhost:5173'}/payment-cancel`,
      metadata: {
        userId: userId,
      }
    };

    sessionParams.allow_promotion_codes = true;

    const session = await stripe.checkout.sessions.create(sessionParams);

    res.json({ sessionId: session.id });
  } catch (err) {
    console.error('Stripe subscription session error:', err);
    res.status(500).json({ error: 'Failed to create subscription session', details: err.message });
  }
});

// Create a Stripe Customer Portal session
app.post('/create-portal-session', verifyToken, async (req, res) => {
  if (!stripe) {
    return res.status(500).json({ error: 'Stripe not configured' });
  }

  try {
    const { data: user } = await supabase
      .from('users')
      .select('stripe_customer_id')
      .eq('id', req.user.id)
      .single();

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: user.stripe_customer_id,
      return_url: `${process.env.CLIENT_ORIGIN || 'http://localhost:5173'}/account`,
    });

    res.json({ url: portalSession.url });
  } catch (err) {
    console.error('Stripe portal session error:', err);
    res.status(500).json({ error: 'Failed to create portal session', details: err.message });
  }
});

// Get user subscription status (protected route)
app.get('/api/subscription-status', verifyToken, async (req, res) => {
  try {
    // Include scheduled_for_cancellation subscriptions in the response
    const { data: subscriptions, error } = await supabase
      .from('user_subscriptions')
      .select('stripe_subscription_status, stripe_current_period_end')
      .eq('user_id', req.user.id)
      .in('stripe_subscription_status', ['active', 'trialing', 'scheduled_for_cancellation']);

    if (error) {
      console.error('Error fetching subscription status:', error);
      return res.status(500).json({ error: 'Failed to fetch subscription status' });
    }

    const hasActiveSubscription = Array.isArray(subscriptions) && subscriptions.length > 0;

    // Return more details for scheduled_for_cancellation
    res.json({
      hasActiveSubscription,
      count: subscriptions?.length || 0,
      statuses: subscriptions?.map(s => s.stripe_subscription_status) || [],
      scheduledForCancellation: subscriptions?.filter(s => s.stripe_subscription_status === 'scheduled_for_cancellation').map(s => ({
        status: s.stripe_subscription_status,
        periodEnd: s.stripe_current_period_end
      })) || []
    });
  } catch (err) {
    console.error('Unexpected error in /api/subscription-status:', err);
    res.status(500).json({ error: 'Unexpected server error' });
  }
});
