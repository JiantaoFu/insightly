import React, { Suspense } from 'react';
import { useParams } from 'react-router-dom';
import BlogLayout from '../components/BlogLayout';
import { blogPosts } from '../blog/Posts';
import NotFound from './NotFound';

const BlogPostPage: React.FC = () => {
  const { slug } = useParams<{ slug: string }>();
  const post = blogPosts.find(p => p.slug === slug);

  if (!post) {
    // Stay on this URL and show the 404 page. A client redirect to /blog
    // would turn the edge's HTTP 404 into a soft 404 (blog list under this slug).
    return <NotFound />;
  }

  const ContentComponent = post.component;
  const canonicalUrl = `https://insightly.top/blog/${post.slug}`;
  const imageUrl = post.banner ? `https://insightly.top${post.banner}` : undefined;
  const publishedDate = new Date(post.date);

  const articleSchema = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: post.title,
    description: post.description,
    ...(isNaN(publishedDate.getTime()) ? {} : { datePublished: publishedDate.toISOString() }),
    ...(imageUrl ? { image: [imageUrl] } : {}),
    mainEntityOfPage: { '@type': 'WebPage', '@id': canonicalUrl },
    author: { '@type': 'Organization', name: 'Insightly' },
    publisher: { '@type': 'Organization', name: 'Insightly', url: 'https://insightly.top' },
  };

  return (
    <BlogLayout
      title={`${post.title} | Insightly Blog`}
      description={post.description}
      keywords={`insightly, blog, ${post.slug}`}
      path={`/blog/${post.slug}`}
      image={imageUrl}
      articleSchema={articleSchema}
    >
      <Suspense fallback={null}>
        <ContentComponent />
      </Suspense>
    </BlogLayout>
  );
};

export default BlogPostPage;